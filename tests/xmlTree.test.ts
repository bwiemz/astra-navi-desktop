import { describe, expect, it } from "vitest";
import { childrenNamed, parseXml } from "./helpers/xmlTree.ts";

describe("the tests' XML reader (tests/helpers/xmlTree.ts)", () => {
  it("reads elements, attributes, text, CDATA, references, comments and instructions", () => {
    const root = parseXml(
      [
        '\uFEFF<?xml version="1.0" encoding="UTF-8"?>',
        "<!-- before -->",
        '<?xml-stylesheet href="a.css"?>',
        "<plugin  id = 'x.y' kind=\"a&amp;b &#x41;&#66;\">",
        "  <name>Bridge &lt;one&gt; &quot;two&quot; &apos;3&apos;</name>",
        "  <description><![CDATA[ <ul><li>& raw</li></ul> ]]></description>",
        "  <!-- inside -->",
        "  <?work in progress?>",
        "  <depends>a</depends>",
        "  <depends>b</depends>",
        '  <ext><one impl="A"/><two impl="B" /></ext>',
        "</plugin >",
        "<!-- after -->",
        "",
      ].join("\r\n"),
    );
    expect(root.name).toBe("plugin");
    expect(root.attributes.get("id")).toBe("x.y");
    expect(root.attributes.get("kind")).toBe("a&b AB");
    expect(childrenNamed(root, "name")[0]?.text).toBe(`Bridge <one> "two" '3'`);
    expect(childrenNamed(root, "description")[0]?.text).toBe(" <ul><li>& raw</li></ul> ");
    expect(childrenNamed(root, "depends").map((d) => d.text)).toEqual(["a", "b"]);
    const ext = childrenNamed(root, "ext")[0];
    expect(ext?.children.map((c) => [c.name, c.attributes.get("impl")])).toEqual([
      ["one", "A"],
      ["two", "B"],
    ]);
  });

  it.each([
    ["a tag closed out of order", "<a><b></a></b>"],
    ["an element never closed", "<a><b></b>"],
    ["a second root", "<a/><b/>"],
    ["text after the root", "<a/>text"],
    ["text before the root", "text<a/>"],
    ["no root at all", "<!-- only a comment -->"],
    ["an attribute given twice", '<a x="1" x="2"/>'],
    ["an unquoted attribute", "<a x=1/>"],
    ["attributes with no space between", '<a x="1"y="2"/>'],
    ["< in an attribute", '<a x="<"/>'],
    ["an undefined entity", "<a>&nbsp;</a>"],
    ["a bare &", "<a>this & that</a>"],
    ["a character reference to no character", "<a>&#0;</a>"],
    ["a malformed character reference", "<a>&#xZZ;</a>"],
    ["-- in a comment", "<a><!-- a -- b --></a>"],
    ["]]> in text", "<a>x ]]> y</a>"],
    ["an unterminated CDATA section", "<a><![CDATA[ x </a>"],
    ["a declaration not at the start", ' <?xml version="1.0"?><a/>'],
    ["a declaration without a version", '<?xml encoding="UTF-8"?><a/>'],
    ["a document type declaration", "<!DOCTYPE a><a/>"],
    ["a name that cannot start a name", "<1a/>"],
    ["a control character", "<a>\u0001</a>"],
  ])("refuses %s", (_, xml) => {
    expect(() => parseXml(xml)).toThrow(/Not well-formed XML at line \d+, column \d+/);
  });

  it("says where the fault is", () => {
    expect(() => parseXml("<a>\n  <b></c>\n</a>")).toThrow(
      'Not well-formed XML at line 2, column 9: "</c>" closes "<b>"',
    );
  });
});
