import { isHomeHostname } from "../../shared/externalHosts.ts";

/**
 * Just enough Markdown for her replies: paragraphs, headings, lists (inside each other, numbered,
 * with boxes to tick), tables, quotes, fenced code, bold, italics, inline code and links.
 * Everything is escaped first, so the assistant's text (which can quote web pages) can never
 * inject markup, and a picture is only ever a link to it: nothing is fetched to show a reply.
 */

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * The site an address leads to, ready to show beside a link's words. It is read the way
 * a browser reads it, so "https://bank.example@evil.example/" names evil.example and a
 * name written in look-alike letters comes out in its plain "xn--" spelling.
 * `escapedUrl` has already been through escapeHtml, and so has the answer.
 */
export function linkHost(escapedUrl: string): string | null {
  const url = escapedUrl
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
  try {
    const { hostname } = new URL(url);
    return hostname === "" ? null : escapeHtml(hostname);
  } catch {
    return null;
  }
}

/**
 * The site an address names as it is written, for comparing with where it really leads:
 * everything between the "//" and the path, without a port, in small letters.
 */
function writtenHost(escapedUrl: string): string {
  const written = /^https?:\/\/([^/?#]*)/i.exec(escapedUrl)?.[1] ?? "";
  return written.replace(/:\d*$/, "").toLowerCase();
}

/** A private-use character that cannot appear in the text once it has been stripped below. */
const MARK = "\uE000";
const MARKED_SPAN = /\uE000(\d+)\uE000/g;

/**
 * Characters that turn the order of the text around them, or cut it off from its
 * surroundings. Web text can carry them, and one left open in her reply would redraw
 * what comes after it, the name of a link's site included. They are taken out of
 * everything she says.
 */
const TURNS_TEXT_AROUND = /[\u202A-\u202E\u2066-\u2069]/g;
/**
 * Characters that draw nothing at all. In a link's words or its address they can only
 * be there to mislead, so there they are taken out too.
 */
// eslint-disable-next-line no-control-regex -- control characters are exactly what this looks for
const DRAWS_NOTHING = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u2060-\u2064\uFEFF]/g;

/*
 * What makes words bold, struck through or slanted. The marks stand right at the words, so that
 * "5 * 3 * 2" keeps its stars. An underscore also needs a gap outside it, for snake_case names and
 * faces such as ^_^, and two of them mean nothing here: `__init__` is more often a name than bold.
 */
const BOLD_SLANTED = /\*\*\*(?![\s*])([^*\n]+?)(?<!\s)\*\*\*(?!\*)/g;
/** Its words may hold a star with a gap after it, or a pair that slants some of them. */
const BOLD = /\*\*(?!\s)((?:[^*\n]|\*(?=\s)|\*(?![\s*])[^*\n]+\*){1,1000}?)(?<!\s)\*\*/g;
const STRUCK = /(?<![\p{L}\p{N}~])~~(?![\s~])([^~\n]+?)(?<!\s)~~(?!~)/gu;
const SLANTED = /(?<![\p{L}\p{N}*])\*(?![\s*])([^*\n]+?)(?<!\s)\*(?![\p{L}\p{N}*])/gu;
const SLANTED_LOW = /(?<=^|[\s([]|&quot;|&#39;)_(?![\s_])([^_\n]+?)(?<!\s)_(?![\p{L}\p{N}_])/gu;

/** A word in which a line could end though it holds no blank: after a dash or a question mark. */
const MAY_BREAK_INSIDE = /[-?](?=\S)/;

/**
 * Keeps each word of code on one line, so that `--exclude` never reads as `--` and `exclude`. A
 * mark that forbids the break would do it too, but it would be copied along with the code.
 */
function wholeWords(escapedCode: string): string {
  return escapedCode.replace(/\S+/g, (word) =>
    MAY_BREAK_INSIDE.test(word) ? `<span class="word">${word}</span>` : word,
  );
}

/**
 * What a line could end after, with the letter that would then begin the next one, or several of
 * them at the end of the word: the `--` that stands alone in `npm test -- -x`.
 */
const BREAK_INSIDE = /(?<![-?])(?:[-?]+(?:&[#\w]+;|[^-?])|[-?]{2,}$)/gu;
/**
 * As many letters of code as the shortest line of a reply, in a list inside a list, holds beside a
 * full stop: with the text at its largest, and at up to 115 %.
 */
const FIT_ALWAYS = 21;
const FIT_USUALLY = 30;
/** The name of an option: `--exclude-from=` */
const OPTION_NAME = /^-{1,2}[\w-]{1,18}(?![\w-])=?/;

/**
 * The same for code in a sentence. The ground that this code stands on cannot follow a box of
 * several lines, so there is none here: each break inside the word is closed by itself. What does
 * not fit goes on to the next line at one of its dashes, but never after those an option begins with.
 */
function wholeWordsInSentence(escapedCode: string): string {
  return escapedCode.replace(/\S+/g, (word) => {
    const letters = word.replace(/&[#\w]+;/g, "&").length;
    const name = OPTION_NAME.exec(word)?.[0].length ?? 0;
    return word.replace(BREAK_INSIDE, (dash, at: number) => {
      if (dash.length > FIT_ALWAYS) return dash;
      const begins = !/[\p{L}\p{N}]/u.test(word.charAt(at - 1));
      if (begins || letters <= FIT_ALWAYS) return `<span class="closed">${dash}</span>`;
      if (at >= name && letters > FIT_USUALLY) return dash;
      return `<span class="closed long">${dash}</span>`;
    });
  });
}

/** Puts finished markup aside and gives back the mark that stands for it. */
type Lift = (html: string) => string;

/** A backslash in front of a mark: the mark means itself, and the backslash is not shown. */
const ESCAPED_MARK = /\\([*_~#|[\]`])/g;
/**
 * What tells that a line's backslashes are its own, as in `C:\Temp\*.log`, `\\server\_new`,
 * `%TEMP%\*`, `.\_old` and `logs\*.txt`: one before a letter or a number (nothing is escaped
 * there), after a drive, a variable or the dots a path begins with, or before `*.txt`.
 */
const OWN_BACKSLASH =
  /\\[\p{L}\p{N}]|(?<![\p{L}\p{N}])[a-z]:\\|%[^%\s]+%\\|(?:^|[\s(]|&quot;|&#39;)\.{1,2}\\|\\\*\.[\p{L}*]/iu;
const MARK_IN_PATH = /\\(\*+|[_~#|[\]`])/g;
const PATH_GOES_ON = /[\\\p{L}\p{N}]/u;

const themselves = (marks: string): string =>
  marks.replace(/./g, (mark) => `&#${mark.charCodeAt(0)};`);

/**
 * Takes the marks with a backslash in front out of the way of the rules for emphasis. In a line with
 * a path every backslash stays: one that is left out names another file than she did.
 */
function escapedMarks(text: string): string {
  if (!text.includes("\\")) return text;
  const lines = text.split("\n").map((line) => {
    if (!OWN_BACKSLASH.test(line)) {
      return line.replace(ESCAPED_MARK, (_match, mark: string) => themselves(mark));
    }
    return line.replace(MARK_IN_PATH, (match: string, marks: string, at: number) => {
      // Stars at the end of a path are the end of bold words, as in `**C:\Users\**`.
      const isOver = !PATH_GOES_ON.test(line.charAt(at + match.length));
      const own = isOver && marks.length > 1 ? marks.length - 2 : marks.length;
      return `\\${themselves(marks.slice(0, own))}${marks.slice(own)}`;
    });
  });
  return lines.join("\n");
}

/** Bold, struck and slanted words. Only ever run over words, never over markup that holds an address. */
function emphasised(text: string, lift: Lift): string {
  const inside = (words: string): string => emphasised(words, lift);
  return escapedMarks(text)
    .replace(BOLD_SLANTED, (_match, words: string) =>
      lift(`<strong><em>${inside(words)}</em></strong>`),
    )
    .replace(BOLD, (_match, words: string) => lift(`<strong>${inside(words)}</strong>`))
    .replace(STRUCK, (_match, words: string) => lift(`<del>${inside(words)}</del>`))
    .replace(SLANTED, (_match, words: string) => lift(`<em>${inside(words)}</em>`))
    .replace(SLANTED_LOW, (_match, words: string) => lift(`<em>${inside(words)}</em>`));
}

const CODE_SPAN = /(?<!`)(`{1,3})(?!`)([^\n]*?[^`\n])\1(?!`)/g;
/** `[words](address "title")`, or a picture's `![words](address)`. An address may hold pairs of ( ). */
const NAMED_LINK =
  /(!?)\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)(?:\s+&quot;[^\n]{0,200}?&quot;)?\)/g;
/**
 * An address on its own, or in < >. Not the one of a named link that was refused above. It ends at
 * a blank, a quotation mark, and any punctuation beyond ASCII (a curly quote, a long dash, the full
 * stop of Chinese): an address has none of its own, but a sentence puts it right beside one. Those
 * that names are written with, as "L’Avare" and "Bose–Einstein" are, are only left off its end.
 */
const BARE_LINK =
  /(?<!\]\()(?<![\p{L}\p{N}])(&lt;)?(https?:\/\/(?:(?!&(?:lt|gt|quot|#39);|(?![!-~’·・‐‑–])\p{P})[^\s\uE000])+)(&gt;)?/gu;
/** What after an address belongs to the sentence, and not to the address. */
const AFTER_ADDRESS = ".,:;!?*_~]’·・‐‑–";

/** How much of an address found in running words is the address: not the full stop after it. */
function addressLength(written: string): number {
  let end = written.length;
  let unopened = written.split(")").length - written.split("(").length;
  for (; end > 0; end -= 1) {
    const last = written.charAt(end - 1);
    if (last === ")" && unopened > 0) unopened -= 1;
    else if (!AFTER_ADDRESS.includes(last) || written.endsWith("&amp;", end)) break;
  }
  return end;
}

/** A link's markup, or null for an address nobody can be sent to. Both are escaped already. */
function linkHtml(url: string, words: string, lift: Lift): string | null {
  const host = linkHost(url);
  if (host === null) return null;
  // An address shown as it is names its own site, unless the name as written is not
  // the name a browser goes to: look-alike letters, a "name@" in front, a number
  // that is really an address. Then the site is named beside it all the same.
  // Words for a link say nothing about where it leads, so there it is always named.
  // The name is set apart from the direction of the words around it.
  const beside =
    words === url && writtenHost(url) === host
      ? ""
      : `<span class="link-host"> (<bdi>${host}</bdi>)</span>`;
  // Built whole and put aside: bold and italics must not reach into the address.
  const shown = words === url ? url : emphasised(words, lift);
  return `<a href="#" data-href="${url}" title="${url}"><bdi>${shown}</bdi></a>${beside}`;
}

/** Words, on one line or more. No rule reaches from one line into the next. */
function renderInline(source: string): string {
  /** Finished pieces of markup, kept out of the text so no later rule can format inside them. */
  const lifted: string[] = [];
  const lift: Lift = (html) => {
    lifted.push(html);
    return `${MARK}${lifted.length - 1}${MARK}`;
  };
  let text = escapeHtml(source)
    .replaceAll(MARK, "")
    .replace(TURNS_TEXT_AROUND, "")
    .replace(CODE_SPAN, (_match, _ticks: string, code: string) =>
      lift(`<code>${wholeWordsInSentence(/^ .* $/.test(code) ? code.slice(1, -1) : code)}</code>`),
    );
  text = text.replace(
    NAMED_LINK,
    (whole: string, _picture: string, rawLabel: string, url: string) => {
      // An address with a code span lifted out of it, or with characters in it that
      // cannot be seen, is not one to send anybody to: it stays the text it is.
      if (url.includes(MARK) || url.replace(DRAWS_NOTHING, "") !== url) {
        return whole.replace(DRAWS_NOTHING, "");
      }
      const label = rawLabel.replace(DRAWS_NOTHING, "");
      // Link text that itself looks like an address must not disagree with the real one.
      const looksLikeAddress = /^\s*(https?:\/\/|www\.)|^[\w-]+(\.[\w-]+)+(\/\S*)?$/i.test(
        label.trim(),
      );
      const shown = label.trim() === "" || (looksLikeAddress && label.trim() !== url) ? url : label;
      const link = linkHtml(url, shown, lift);
      // An address nothing can make sense of is left as the text it is, not made a link.
      return link === null ? `${label} (${url})` : lift(link);
    },
  );
  text = text.replace(
    BARE_LINK,
    (
      whole: string,
      open: string | undefined,
      written: string,
      close: string | undefined,
      at: number,
      all: string,
    ) => {
      const url = written.slice(0, addressLength(written));
      // Not an address on this computer or in this home: the main process opens none of those.
      const opens =
        /^[^@]+\.[a-z][a-z0-9-]+$/.test(writtenHost(url)) && !isHomeHostname(linkHost(url) ?? "");
      if (!opens || all.startsWith(MARK, at + whole.length)) return whole;
      if (url.replace(DRAWS_NOTHING, "") !== url) return whole;
      const link = linkHtml(url, url, lift);
      if (link === null) return whole;
      const rest = written.slice(url.length);
      return open && close && rest === ""
        ? lift(link)
        : `${open ?? ""}${lift(link)}${rest}${close ?? ""}`;
    },
  );
  text = emphasised(text, lift);
  // What was put aside can hold marks of its own, but only of pieces put aside before it.
  for (let left = lifted.length; left > 0 && text.includes(MARK); left -= 1) {
    text = text.replace(MARKED_SPAN, (_match, index: string) => lifted[Number(index)] ?? "");
  }
  return text.replaceAll("\n", "<br>");
}

// ---------- blocks ----------

/** How far quotes and lists may sit inside each other; deeper ones are shown as the text they are. */
const MAX_DEPTH = 8;

/** `words` are a paragraph's, without its <p>: an item of a list leaves that out. */
type Kind = "words" | "list" | "other";

/** A table, a list or a box of code, as far as it has been written. */
interface Growing {
  readonly kind: Kind;
  readonly html: string;
  /** The line after it. */
  readonly next: number;
  /**
   * The first of its rows, items or lines that can still change, once there is one before it: that
   * is where to read on when more has been written. The ones before are finished, and what `readOn`
   * gives leaves them out.
   */
  readonly last: ReadOn | null;
}

interface ReadOn {
  readonly line: number;
  /** How many rows, items or lines stand before it. */
  readonly before: number;
  readonly readOn: (lines: readonly string[]) => Growing;
}

interface Block {
  readonly kind: Kind;
  /** The line it begins at. */
  readonly line: number;
  readonly html: string;
  readonly last?: ReadOn | null;
}

const isBlank = (line: string | undefined): boolean => line === undefined || line.trim() === "";
const htmlOf = (block: Block): string =>
  block.kind === "words" ? `<p>${block.html}</p>` : block.html;

/** How far a line is set in; a tab goes to the next fourth place. */
function indentOf(line: string): number {
  let width = 0;
  for (const char of line) {
    if (char === "\t") width += 4 - (width % 4);
    else if (/\s/.test(char)) width += 1;
    else break;
  }
  return width;
}

/** The line without the first `width` places it is set in, or as many as there are. */
function outdent(line: string, width: number): string {
  let at = 0;
  for (let passed = 0; at < line.length && /\s/.test(line.charAt(at)); at += 1) {
    passed += line.charAt(at) === "\t" ? 4 - (passed % 4) : 1;
    if (passed > width) break;
  }
  return line.slice(at);
}

interface Fence {
  readonly indent: number;
  readonly marks: string;
  readonly language: string;
}

function openingFence(line: string): Fence | null {
  const found = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  const marks = found?.[1];
  const info = found?.[2] ?? "";
  // "```like this```" on one line is a code span.
  if (marks === undefined || (marks.startsWith("`") && info.includes("`"))) return null;
  return {
    indent: indentOf(line),
    marks,
    language: /^\s*([\w+#.-]{1,24})/.exec(info)?.[1] ?? "",
  };
}

function closesFence(line: string, fence: Fence): boolean {
  const written = line.trim();
  return (
    written.startsWith(fence.marks) && written === fence.marks.charAt(0).repeat(written.length)
  );
}

/**
 * The code of a fence whose lines begin at `lines[from]`, up to the line that closes it, or to the
 * end while it is still being written. `before` lines of it were read earlier. Each line is an
 * element of its own, so that a new word lays out one line and not all of them. Its line end is
 * inside it: the text of them all is the code to the letter.
 */
function readCode(lines: readonly string[], from: number, fence: Fence, before = 0): Growing {
  let end = from;
  while (end < lines.length && !closesFence(lines[end] ?? "", fence)) end += 1;
  const code = end > from ? lines.slice(from, end) : [""];
  const html = code.map((line, n) => {
    // Code is shown letter for letter, except for what would redraw the letters
    // around it: a command must read the way it would run.
    const shown = outdent(line, fence.indent).replace(TURNS_TEXT_AROUND, "");
    const lineEnd = n < code.length - 1 ? "\n" : "";
    return `<span class="line">${wholeWords(escapeHtml(shown))}${lineEnd}</span>`;
  });
  // The last line may yet turn into the one that closes the fence, and a closing one into a line of
  // code. Either way the line above it changes too: only one that is followed ends in a line end.
  const line = end < lines.length ? end - 1 : end - 2;
  const finished = before + line - from;
  return {
    kind: "other",
    html:
      `<div class="code-box"><div class="code-head"><span class="code-label">${escapeHtml(fence.language) || "Code"}</span>` +
      `<button type="button" class="code-copy" aria-label="Copy code block">Copy</button></div>` +
      `<pre><code>${html.join("")}</code></pre></div>`,
    next: end + 1,
    last:
      finished < 1
        ? null
        : { line, before: finished, readOn: (more) => readCode(more, 0, fence, finished) },
  };
}

/** A table row's cells. `\|` is a bar inside a cell. */
function cellsOf(line: string): string[] {
  const row = line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "");
  return row.split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll("\\|", "|"));
}

/** Each column's class when `line` heads a table, that is, when the line under it rules it off. */
function tableColumns(line: string, under: string | undefined): string[] | null {
  if (!line.includes("|") || !under?.includes("-") || !under.includes("|")) return null;
  const rules = cellsOf(under);
  if (rules.length !== cellsOf(line).length || !rules.every((rule) => /^:?-+:?$/.test(rule))) {
    return null;
  }
  return rules.map((rule) => {
    if (!rule.endsWith(":")) return "";
    return rule.startsWith(":") ? ' class="is-centred"' : ' class="num"';
  });
}

function rowHtml(tag: "th" | "td", line: string, columns: readonly string[]): string {
  const cells = cellsOf(line);
  const scope = tag === "th" ? ' scope="col"' : "";
  // A row with too many cells keeps their words: the last column takes the rest.
  if (cells.length > columns.length) {
    cells.push(cells.splice(columns.length - 1).join(" | "));
  }
  const html = columns.map((column, n) => {
    // A cell has no other way to a new line than `<br>`, so there it is one, but not in code.
    const words = (cells[n] ?? "").replace(/`[^`]*`|<br\s?\/?>/gi, (found) =>
      found.startsWith("`") ? found : "\n",
    );
    return `<${tag}${scope}${column}>${renderInline(words)}</${tag}>`;
  });
  return `<tr>${html.join("")}</tr>`;
}

/** The table whose rows begin at `lines[from]`. `before` rows of it were read earlier. */
function readTable(
  lines: readonly string[],
  from: number,
  head: string,
  columns: readonly string[],
  before = 0,
): Growing {
  let rows = "";
  let next = from;
  for (let row = lines[next]; row?.includes("|"); row = lines[next]) {
    rows += rowHtml("td", row, columns);
    next += 1;
  }
  const finished = before + next - from - 1;
  return {
    kind: "other",
    html: `<div class="table-box"><table><thead>${head}</thead><tbody>${rows}</tbody></table></div>`,
    next,
    last:
      finished < 1
        ? null
        : {
            line: next - 1,
            before: finished,
            readOn: (more) => readTable(more, 0, head, columns, finished),
          },
  };
}

interface ListItem {
  readonly indent: number;
  /** The number it was given, or null for a bullet. */
  readonly number: number | null;
  readonly text: string;
  /** Where its own words begin: what is set in this far under it belongs to it. */
  readonly inner: number;
}

function listItem(line: string | undefined): ListItem | null {
  const found = /^(\s*)(?:[-*+•]|(\d{1,9})[.)])(\s+)(.*)$/.exec(line ?? "");
  if (!found || line === undefined) return null;
  const [whole = "", before = "", number, gap = "", text = ""] = found;
  const marker = whole.length - before.length - gap.length - text.length;
  const indent = indentOf(before);
  return {
    indent,
    number: number === undefined ? null : Number(number),
    text,
    inner: indent + marker + (gap.length > 4 ? 1 : gap.length),
  };
}

/** What an item of a list has to know of those before it. */
interface ListSoFar {
  readonly first: ListItem;
  readonly before: number;
  /** The number that comes next by itself. */
  readonly expected: number;
  readonly highest: number;
}

/** The list one of whose items, its first or one it was read up to, begins at `lines[from]`. */
function readList(
  lines: readonly string[],
  from: number,
  soFar: ListSoFar,
  depth: number,
): Growing {
  const { first } = soFar;
  const ordered = first.number !== null;
  /** An item of this list, not of one inside it and not of another kind. */
  const sibling = (line: string | undefined): ListItem | null => {
    const item = listItem(line);
    return item && (item.number !== null) === ordered && item.indent < first.indent + 2
      ? item
      : null;
  };
  /** The first line from `at` on that is not blank. */
  const past = (at: number): number => {
    let next = at;
    while (next < lines.length && isBlank(lines[next])) next += 1;
    return next;
  };
  let html = "";
  let { before, expected, highest } = soFar;
  let last: ReadOn | null = null;
  let next = from;
  for (let item = sibling(lines[next]); item !== null; item = sibling(lines[next])) {
    if (before > 0) {
      const upToHere: ListSoFar = { first, before, expected, highest };
      last = { line: next, before, readOn: (more) => readList(more, 0, upToHere, depth) };
    }
    const own = [item.text];
    let fence = openingFence(item.text);
    next += 1;
    while (next < lines.length) {
      // A blank line is inside the item when what comes after it is.
      const at: number = fence ? next : past(next);
      const line = lines[at];
      if (line === undefined || (!fence && indentOf(line) < first.indent + 2)) break;
      if (at > next) own.push("");
      const inside = outdent(line, item.inner);
      own.push(inside);
      if (!fence) fence = openingFence(inside);
      else if (closesFence(inside, fence)) fence = null;
      next = at + 1;
    }
    // Numbers go up by one by themselves, also where every item is written "1."; one that does
    // something else, as in a countdown, is given its own.
    const given = item.number;
    const jumps = given !== null && given !== expected && given !== first.number;
    html += itemHtml(own, jumps ? ` value="${given}"` : "", depth);
    const number = jumps ? given : expected;
    highest = Math.max(highest, number);
    expected = number + 1;
    before += 1;
    const after = past(next);
    if (sibling(lines[after])) next = after;
  }
  if (!ordered) return { kind: "list", html: `<ul>${html}</ul>`, next, last };
  const start = first.number === 1 ? "" : ` start="${first.number}"`;
  // The style sheet makes room for two figures by itself.
  const figures = String(highest).length;
  const room = figures > 2 ? ` data-figures="${figures}"` : "";
  return { kind: "list", html: `<ol${start}${room}>${html}</ol>`, next, last };
}

function itemHtml(lines: string[], attributes: string, depth: number): string {
  const box = /^\[([ xX])\](?:\s+|$)/.exec(lines[0] ?? "");
  if (box) lines[0] = (lines[0] ?? "").slice(box[0].length);
  const blocks = readBlocks(lines, depth + 1);
  const lone =
    blocks[0]?.kind === "words" && !blocks.slice(1).some((block) => block.kind === "words");
  const html = blocks.map((block, n) => (lone && n === 0 ? block.html : htmlOf(block))).join("");
  if (!box) return `<li${attributes}>${html}</li>`;
  const done = box[1] !== " ";
  const mark = `<span class="task-mark${done ? " is-done" : ""}" role="img" aria-label="${done ? "Done" : "Not done"}"></span>`;
  return `<li${attributes} class="task">${mark}${html}</li>`;
}

const QUOTED = /^\s{0,3}>(?:\s|>|$)/;
const RULED_OFF = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;

function readBlocks(lines: readonly string[], depth: number, from = 0): Block[] {
  const blocks: Block[] = [];
  let words: string[] = [];
  let next = from;
  const endWords = (): void => {
    if (words.length === 0) return;
    const html = renderInline(words.join("\n"));
    blocks.push({ kind: "words", line: next - words.length, html });
    words = [];
  };
  while (next < lines.length) {
    const line = lines[next] ?? "";
    const add = (block: Growing): void => {
      endWords();
      blocks.push({ ...block, line: next });
      next = block.next;
    };
    const addWhole = (html: string, after: number): void =>
      add({ kind: "other", html, next: after, last: null });

    if (isBlank(line)) {
      endWords();
      next += 1;
      continue;
    }

    const fence = openingFence(line);
    if (fence) {
      add(readCode(lines, next + 1, fence));
      continue;
    }

    const heading = /^\s{0,3}(#{1,6})\s+(\S.*)$/.exec(line);
    if (heading) {
      // Two sizes are enough in a balloon, and the page has its own first and second level.
      const tag = (heading[1] ?? "").length < 3 ? "h3" : "h4";
      const title = (heading[2] ?? "").trim().replace(/(?<=\S)\s+#+$/, "");
      addWhole(`<${tag}>${renderInline(title)}</${tag}>`, next + 1);
      continue;
    }

    if (RULED_OFF.test(line)) {
      addWhole("<hr>", next + 1);
      continue;
    }

    if (depth < MAX_DEPTH && QUOTED.test(line)) {
      let end = next + 1;
      while (end < lines.length && QUOTED.test(lines[end] ?? "")) end += 1;
      const quoted = lines.slice(next, end).map((text) => text.replace(/^\s{0,3}>\s?/, ""));
      const html = readBlocks(quoted, depth + 1)
        .map(htmlOf)
        .join("");
      addWhole(`<blockquote>${html}</blockquote>`, end);
      continue;
    }

    const item = depth < MAX_DEPTH ? listItem(line) : null;
    if (item) {
      const expected = item.number ?? 0;
      const soFar = { first: item, before: 0, expected, highest: expected };
      add(readList(lines, next, soFar, depth));
      continue;
    }

    const columns = tableColumns(line, lines[next + 1]);
    if (columns) {
      add(readTable(lines, next + 2, rowHtml("th", line, columns), columns));
      continue;
    }

    words.push(line);
    next += 1;
  }
  endWords();
  return blocks;
}

/** One finished part of a reply: a single element. */
export interface MarkdownBlock {
  /** Where the text it is made from begins. */
  readonly start: number;
  readonly html: string;
  /**
   * How many of its rows, items or lines `html` leaves out, because they were finished before. Only
   * the first block of a text that is read on can leave any out.
   */
  readonly left: number;
}

/** Where to read on in a text that has grown. */
export interface Resume {
  /** The block that can still change begins here. Those before it stay as they are. */
  readonly start: number;
  /** A long table, list or box of code is read on from its last row, item or lines: from here. */
  readonly at: number;
  readonly within: ReadOn | null;
}

const FROM_THE_START: Resume = { start: 0, at: 0, within: null };

/** The text with one kind of line end, which is how `markdownBlocks` counts. */
export function oneLineEnd(source: string): string {
  return source.includes("\r") ? source.replace(/\r\n?/g, "\n") : source;
}

/**
 * The blocks of a text that has been through `oneLineEnd`, from `from` on. `resume` is where to go
 * on from when more text has been added at the end: what begins before it stays as it is, whatever
 * comes. The last block can still change. So can the one before it when no blank line parts them (a
 * rule of dashes becomes words of that paragraph again), or when it is a list, which goes on after
 * a blank line.
 */
export function markdownBlocks(
  source: string,
  from: Resume = FROM_THE_START,
): { blocks: MarkdownBlock[]; resume: Resume } {
  const lines = source.slice(from.at).split("\n");
  const goesOn = from.within?.readOn(lines);
  const read = readBlocks(lines, 0, goesOn?.next);
  if (goesOn) read.unshift({ ...goesOn, line: 0 });
  const starts: number[] = [];
  let start = from.at;
  for (const line of lines) {
    starts.push(start);
    start += line.length + 1;
  }
  const startOf = (block: Block): number =>
    goesOn && block === read[0] ? from.start : (starts[block.line] ?? from.at);
  const blocks = read.map((block, n) => ({
    start: startOf(block),
    html: htmlOf(block),
    left: n === 0 ? (from.within?.before ?? 0) : 0,
  }));
  const last = read.at(-1);
  const before = read.at(-2);
  const open =
    last && before && (before.kind === "list" || !isBlank(lines[last.line - 1])) ? before : last;
  if (!open) return { blocks, resume: from };
  const within = open.last ?? null;
  const at = within ? (starts[within.line] ?? from.at) : startOf(open);
  return { blocks, resume: { start: startOf(open), at, within } };
}

export function renderMarkdown(source: string): string {
  return markdownBlocks(oneLineEnd(source))
    .blocks.map((block) => block.html)
    .join("");
}
