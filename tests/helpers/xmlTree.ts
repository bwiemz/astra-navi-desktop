/**
 * A strict XML 1.0 reader for tests, in Node: no test may need `python3` for this (a Windows PC
 * has none, only the Microsoft Store alias). It reads a document into a tree of elements and
 * refuses one that is not well formed, as Python's `xml.etree` (expat) does: a tag left open or
 * closed out of order, an attribute twice or unquoted, `<` in an attribute, an entity that is not
 * one of XML's five, a bad character reference, `--` in a comment, `]]>` in text, text or a second
 * element after the root. A document type declaration is refused too: none is needed here, and
 * reading its internal subset is more than a test helper should do.
 */

export interface XmlElement {
  name: string;
  attributes: ReadonlyMap<string, string>;
  children: XmlElement[];
  /** The element's own character data (text and CDATA, entities decoded), not its children's. */
  text: string;
}

// XML 1.0 (fifth edition) NameStartChar and NameChar.
const NAME_START =
  ":A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF" +
  "\\u200C-\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD" +
  "\\u{10000}-\\u{EFFFF}";
// The combining marks (U+0300 to U+036F) come first: a range of them, not a mark on what precedes.
const NAME_CHAR = `\\u0300-\\u036F${NAME_START}\\-.0-9\\u00B7\\u203F-\\u2040`;
const NAME_RE = new RegExp(`[${NAME_START}][${NAME_CHAR}]*`, "uy");
/** Characters XML 1.0 forbids anywhere in a document. */
const FORBIDDEN_CHAR_RE = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const PREDEFINED_ENTITIES = new Map([
  ["lt", "<"],
  ["gt", ">"],
  ["amp", "&"],
  ["apos", "'"],
  ["quot", '"'],
]);

function isXmlChar(code: number): boolean {
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

class XmlReader {
  private readonly src: string;
  private pos = 0;

  constructor(src: string) {
    this.src = src;
  }

  private fail(what: string): never {
    const before = this.src.slice(0, this.pos);
    const line = before.split("\n").length;
    const column = this.pos - before.lastIndexOf("\n");
    throw new Error(`Not well-formed XML at line ${line}, column ${column}: ${what}`);
  }

  private startsWith(text: string): boolean {
    return this.src.startsWith(text, this.pos);
  }

  private expect(text: string): void {
    if (!this.startsWith(text)) this.fail(`expected "${text}"`);
    this.pos += text.length;
  }

  private skipSpace(): boolean {
    const start = this.pos;
    while (/[ \t\r\n]/.test(this.src[this.pos] ?? "")) this.pos += 1;
    return this.pos > start;
  }

  private name(): string {
    NAME_RE.lastIndex = this.pos;
    const match = NAME_RE.exec(this.src);
    if (!match) this.fail("expected a name");
    this.pos += match[0].length;
    return match[0];
  }

  /** Up to (not including) `end`, which must follow. */
  private until(end: string, what: string): string {
    const at = this.src.indexOf(end, this.pos);
    if (at < 0) this.fail(`${what} is not closed with "${end}"`);
    const body = this.src.slice(this.pos, at);
    this.pos = at + end.length;
    return body;
  }

  /** Decodes `&...;` references in text or an attribute value; any other `&` is an error. */
  private decode(raw: string, startPos: number): string {
    return raw.replace(/&([^;&\s]*)(;?)/g, (_, ref: string, semi: string, offset: number) => {
      const fail = (what: string): never => {
        this.pos = startPos + offset;
        return this.fail(what);
      };
      if (!semi) return fail("an & that starts no reference");
      const charRef = /^#(?:x([0-9A-Fa-f]+)|([0-9]+))$/.exec(ref);
      if (charRef) {
        const code = charRef[1] ? Number.parseInt(charRef[1], 16) : Number(charRef[2]);
        if (!isXmlChar(code)) return fail(`character reference &${ref}; is not a character`);
        return String.fromCodePoint(code);
      }
      const value = PREDEFINED_ENTITIES.get(ref);
      return value ?? fail(`undefined entity &${ref};`);
    });
  }

  /** Comments, processing instructions and white space between the root and its neighbours. */
  private misc(): void {
    for (;;) {
      this.skipSpace();
      if (this.startsWith("<!--")) this.comment();
      else if (this.startsWith("<?")) this.processingInstruction();
      else return;
    }
  }

  private comment(): void {
    this.expect("<!--");
    const body = this.until("-->", "a comment");
    if (body.includes("--") || body.endsWith("-")) this.fail('"--" inside a comment');
  }

  private processingInstruction(): void {
    this.expect("<?");
    const target = this.name();
    if (target.toLowerCase() === "xml") this.fail("an XML declaration that is not at the start");
    if (!this.startsWith("?>") && !this.skipSpace()) this.fail("expected space after the target");
    this.until("?>", "a processing instruction");
  }

  private declaration(): void {
    // `<?xml-stylesheet ...?>` is a processing instruction, not the declaration.
    if (!this.startsWith("<?xml") || !/[ \t\r\n]/.test(this.src[this.pos + 5] ?? "")) return;
    this.pos += 5;
    const body = this.until("?>", "the XML declaration");
    if (!/^\s+version\s*=\s*(["'])1\.[0-9]+\1/.test(body)) {
      this.fail("an XML declaration without a version");
    }
  }

  private attributes(): Map<string, string> {
    const attributes = new Map<string, string>();
    for (;;) {
      const spaced = this.skipSpace();
      if (this.startsWith("/>") || this.startsWith(">")) return attributes;
      if (!spaced) this.fail("expected space before an attribute");
      const name = this.name();
      if (attributes.has(name)) this.fail(`attribute "${name}" given twice`);
      this.skipSpace();
      this.expect("=");
      this.skipSpace();
      const quote = this.src[this.pos];
      if (quote !== '"' && quote !== "'") this.fail(`attribute "${name}" is not quoted`);
      this.pos += 1;
      const start = this.pos;
      const raw = this.until(quote, `attribute "${name}"`);
      if (raw.includes("<")) {
        this.pos = start + raw.indexOf("<");
        this.fail(`"<" in attribute "${name}"`);
      }
      // A literal tab or line break in a value is read as a space (attribute normalization).
      attributes.set(name, this.decode(raw, start).replace(/[\t\n\r]/g, " "));
    }
  }

  private element(): XmlElement {
    this.expect("<");
    const name = this.name();
    const element: XmlElement = { name, attributes: this.attributes(), children: [], text: "" };
    if (this.startsWith("/>")) {
      this.pos += 2;
      return element;
    }
    this.expect(">");
    for (;;) {
      const start = this.pos;
      const lt = this.src.indexOf("<", this.pos);
      if (lt < 0) this.fail(`element "${name}" is not closed`);
      const raw = this.src.slice(this.pos, lt);
      if (raw.includes("]]>")) {
        this.pos = start + raw.indexOf("]]>");
        this.fail('"]]>" in text');
      }
      element.text += this.decode(raw, start);
      this.pos = lt;
      if (this.startsWith("</")) {
        this.pos += 2;
        const closing = this.name();
        if (closing !== name) this.fail(`"</${closing}>" closes "<${name}>"`);
        this.skipSpace();
        this.expect(">");
        return element;
      }
      if (this.startsWith("<![CDATA[")) {
        this.pos += "<![CDATA[".length;
        element.text += this.until("]]>", "a CDATA section");
      } else if (this.startsWith("<!--")) {
        this.comment();
      } else if (this.startsWith("<?")) {
        this.processingInstruction();
      } else if (this.startsWith("<!")) {
        this.fail("a declaration inside an element");
      } else {
        element.children.push(this.element());
      }
    }
  }

  document(): XmlElement {
    const bad = FORBIDDEN_CHAR_RE.exec(this.src);
    if (bad) {
      this.pos = bad.index;
      this.fail(`character U+${(bad[0].codePointAt(0) ?? 0).toString(16).toUpperCase()}`);
    }
    if (this.src.charCodeAt(0) === 0xfeff) this.pos = 1;
    this.declaration();
    this.misc();
    if (this.startsWith("<!DOCTYPE")) this.fail("a document type declaration (not supported)");
    if (!this.startsWith("<")) this.fail("expected the root element");
    const root = this.element();
    this.misc();
    if (this.pos < this.src.length) this.fail("content after the root element");
    return root;
  }
}

/** Reads a whole XML document; throws on anything that is not well-formed XML 1.0. */
export function parseXml(src: string): XmlElement {
  return new XmlReader(src.replace(/\r\n?/g, "\n")).document();
}

/** The element's children with the given name, in document order. */
export function childrenNamed(element: XmlElement, name: string): XmlElement[] {
  return element.children.filter((child) => child.name === name);
}
