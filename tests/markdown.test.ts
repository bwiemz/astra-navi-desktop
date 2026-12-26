import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { sanitizeExternalOpenUrl } from "../src/main/windowSecurity.ts";
import { linkHost, renderMarkdown } from "../src/renderer/src/markdown.ts";
import { fastestBusyMs } from "./helpers/fastestRun.ts";

/** A block of code as it is shown: what it is written in and Copy above it. */
const codeBox = (label: string, code: string): string =>
  `<div class="code-box"><div class="code-head"><span class="code-label">${label}</span>` +
  '<button type="button" class="code-copy" aria-label="Copy code block">Copy</button></div>' +
  `<pre><code>${code.replace(/.*\n|.+$|^$/g, '<span class="line">$&</span>')}</code></pre></div>`;
/** A word of code in which a line may not end. */
const word = (written: string): string => `<span class="word">${written}</span>`;

const { document } = new Window();
/** The HTML read as a browser reads it: elements taken for elements, `&lt;` for a character. */
function read(html: string) {
  const box = document.createElement("div");
  box.innerHTML = html;
  return box;
}
const wordsOf = (html: string): string => read(html).textContent;

describe("renderMarkdown", () => {
  it("escapes markup in the assistant's text", () => {
    const html = renderMarkdown('<img src=x onerror="alert(1)"> & <script>');
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;img");
  });

  it("renders bold, code and paragraphs", () => {
    expect(renderMarkdown("**Done.** Run `ls -la`\nnext line\n\nSecond")).toBe(
      '<p><strong>Done.</strong> Run <code>ls <span class="closed">-l</span>a</code><br>next line</p><p>Second</p>',
    );
  });

  it("does not format inside inline code", () => {
    expect(renderMarkdown("`**not bold**`")).toBe("<p><code>**not bold**</code></p>");
  });

  it("renders bullet and numbered lists", () => {
    expect(renderMarkdown("- one\n- two")).toBe("<ul><li>one</li><li>two</li></ul>");
    expect(renderMarkdown("1. one\n2. two")).toBe("<ol><li>one</li><li>two</li></ol>");
  });

  it("renders fenced code, including one that is still streaming", () => {
    expect(renderMarkdown("```sh\necho <hi>\n```")).toBe(codeBox("sh", "echo &lt;hi&gt;"));
    expect(renderMarkdown("```\nhalf")).toBe(codeBox("Code", "half"));
  });

  it("only links web addresses, and never as a live href", () => {
    const html = renderMarkdown("[site](https://example.com/a?b=1) [bad](javascript:alert(1))");
    expect(html).toContain(
      '<a href="#" data-href="https://example.com/a?b=1" title="https://example.com/a?b=1"><bdi>site</bdi></a>',
    );
    expect(html).not.toContain('data-href="javascript');
  });

  it("shows the real address when the link text pretends to be a different one", () => {
    const html = renderMarkdown("[https://bank.example](https://evil.example/login)");
    expect(html).toContain("><bdi>https://evil.example/login</bdi></a>");
    expect(html).not.toContain("https://bank.example<");
    expect(renderMarkdown("[bank.example](https://evil.example/)")).toContain(
      "><bdi>https://evil.example/</bdi></a>",
    );
    expect(renderMarkdown("[the Arch wiki](https://wiki.archlinux.org/)")).toContain(
      "><bdi>the Arch wiki</bdi></a>",
    );
  });

  it("names the site beside a link whose text is words", () => {
    expect(renderMarkdown("[the Arch wiki](https://wiki.archlinux.org/title/KDE)")).toContain(
      '><bdi>the Arch wiki</bdi></a><span class="link-host"> (<bdi>wiki.archlinux.org</bdi>)</span>',
    );
    // Not when the text is the address itself: that would only say it twice.
    expect(renderMarkdown("[https://example.com/a](https://example.com/a)")).not.toContain(
      "link-host",
    );
    expect(renderMarkdown("[bank.example](https://evil.example/)")).not.toContain("link-host");
  });

  it("names the site a browser would really go to", () => {
    // What comes before an @ is a user name, not the site.
    expect(renderMarkdown("[your bank](https://bank.example@evil.example/login)")).toContain(
      '<span class="link-host"> (<bdi>evil.example</bdi>)</span>',
    );
    expect(renderMarkdown("[x](https://EXAMPLE.com:8443/a?b=1&c=2)")).toContain(
      "(<bdi>example.com</bdi>)",
    );
    // Letters that only look like Latin ones come out in their plain spelling.
    expect(linkHost("https://\u0430pple.com/")).toBe("xn--pple-43d.com");
  });

  it("leaves an address nothing can make sense of as text, not as a link", () => {
    const html = renderMarkdown("[here](https://[not-an-address/)");
    expect(html).not.toContain("<a ");
    expect(html).toContain("here (https://[not-an-address/)");
    expect(linkHost("https://[not-an-address/")).toBeNull();
  });

  it("cannot break out of the link attribute", () => {
    const html = renderMarkdown('[x](https://example.com/"onmouseover="alert(1))');
    expect(html).not.toContain('"onmouseover="');
  });

  // Web text can carry characters that turn the order of what follows around. Left in a
  // link's words, they would redraw the name of the site that is shown beside it.
  it("takes the characters that turn text around out of everything she says", () => {
    const turned = "\u202Eevil\u202C \u2066x\u2069";
    const html = renderMarkdown(
      `before ${turned} [\u202Ebank\u202D](https://evil.example/a) after`,
    );
    expect(html).not.toMatch(/[\u202A-\u202E\u2066-\u2069]/);
    expect(html).toContain("<bdi>bank</bdi></a>");
    expect(html).toContain('<span class="link-host"> (<bdi>evil.example</bdi>)</span>');
    expect(renderMarkdown("- \u202Eitem")).toBe("<ul><li>item</li></ul>");
  });

  it("takes characters that draw nothing out of a link's words", () => {
    const html = renderMarkdown("[my\u200B \u200Fbank\u00AD\u0007\uFEFF](https://evil.example/)");
    expect(html).toContain("<bdi>my bank</bdi></a>");
    // Words made of nothing but such characters would be a link nobody can see: the address is shown.
    expect(renderMarkdown("[\u200B\u200E](https://evil.example/)")).toContain(
      "<bdi>https://evil.example/</bdi></a>",
    );
    // And they cannot hide an address inside the words, so that it is taken for honest ones.
    expect(renderMarkdown("[bank\u200B.example](https://evil.example/)")).toContain(
      "<bdi>https://evil.example/</bdi></a>",
    );
  });

  it("does not make a link of an address with unseen characters in it", () => {
    for (const address of [
      "https://evil.example/\u200Ba",
      "https://exam\u00ADple.com/",
      "https://example.com/\u0001",
    ]) {
      const html = renderMarkdown(`[here](${address})`);
      expect(html, JSON.stringify(address)).not.toContain("<a ");
      for (const unseen of ["\u0001", "\u00AD", "\u200B"]) expect(html).not.toContain(unseen);
    }
    // A character that turns text around is gone before the address is read, so the link
    // that is made leads where its tooltip says, spelled the way it is drawn.
    const turned = renderMarkdown("[here](https://example.com/\u202Egnp.exe)");
    expect(turned).toContain(
      'data-href="https://example.com/gnp.exe" title="https://example.com/gnp.exe"',
    );
  });

  it("sets the site's name apart from the direction of the words around it", () => {
    // Hebrew words for a link: the site beside them still reads left to right.
    const html = renderMarkdown("[\u05D1\u05E0\u05E7](https://evil.example/)");
    expect(html).toContain("<bdi>\u05D1\u05E0\u05E7</bdi></a>");
    expect(html).toContain("(<bdi>evil.example</bdi>)");
  });

  // Bold and italics used to run over the finished link, address and all.
  it("never formats inside a link's address", () => {
    const address = "https://x.example/a**b**c";
    const html = renderMarkdown(`[docs](${address}) and **bold**`);
    expect(html).toContain(`data-href="${address}" title="${address}"`);
    expect(html).toContain("<strong>bold</strong>");
    expect(html.match(/<strong>/g)).toHaveLength(1);

    const starred = renderMarkdown(
      "see *[a](https://x.example/*one*) and [b](https://x.example/*two*)*",
    );
    expect(starred).toContain('data-href="https://x.example/*one*"');
    expect(starred).toContain('data-href="https://x.example/*two*"');
    expect(starred).not.toMatch(/data-href="[^"]*</);
  });

  it("keeps two links' markup whole when stars sit in both addresses", () => {
    const html = renderMarkdown("[a](https://x.example/**1) then [b](https://x.example/**2)");
    expect(html).toContain('data-href="https://x.example/**1"');
    expect(html).toContain('data-href="https://x.example/**2"');
    expect(html).not.toContain("<strong>");
    expect(html.match(/<a /g)).toHaveLength(2);
    expect(html.match(/<\/a>/g)).toHaveLength(2);
  });

  it("still formats a link's words, and a code span among them", () => {
    const html = renderMarkdown("[**the** `pacman` page](https://wiki.archlinux.org/title/Pacman)");
    expect(html).toContain("<bdi><strong>the</strong> <code>pacman</code> page</bdi></a>");
    expect(html).toContain('data-href="https://wiki.archlinux.org/title/Pacman"');
  });

  it("does not make a link of an address with a code span in it", () => {
    const html = renderMarkdown("[x](https://e.example/`a`)");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("data-href");
    expect(html).toContain("<code>a</code>");
  });

  it("leaves nothing of its own marks behind", () => {
    const html = renderMarkdown("\uE0000\uE000 `a` [x](https://e.example/) \uE0005\uE000");
    expect(html).not.toContain("\uE000");
    expect(html.match(/<code>/g)).toHaveLength(1);
    expect(html.match(/<a /g)).toHaveLength(1);
  });

  it("names the real site beside an address that is written to look like another", () => {
    // Cyrillic letters that look like "apple": shown as written, it would pass for it.
    const lookAlike = "https://аррӏе.com/login";
    for (const source of [`[${lookAlike}](${lookAlike})`, `[apple.com](${lookAlike})`]) {
      const html = renderMarkdown(source);
      expect(html).toContain(`data-href="${lookAlike}"`);
      expect(html).toContain('<span class="link-host"> (<bdi>xn--80ak6aa92e.com</bdi>)</span>');
    }
    // A name in front of an @, and a number that is really an address.
    expect(
      renderMarkdown("[https://bank.example@evil.example/](https://bank.example@evil.example/)"),
    ).toContain("(<bdi>evil.example</bdi>)");
    expect(renderMarkdown("[http://2130706433/](http://2130706433/)")).toContain(
      "(<bdi>127.0.0.1</bdi>)",
    );
  });

  it("does not say an honest address twice, whatever its capitals or port", () => {
    for (const address of [
      "https://example.com/a",
      "https://Example.COM/a",
      "https://example.com:8443/a?b=1",
      "http://192.168.1.10:8006",
    ]) {
      expect(renderMarkdown(`[${address}](${address})`), address).not.toContain("link-host");
    }
  });

  it("takes the characters that turn text around out of fenced code too", () => {
    const html = renderMarkdown("```\nrm -rf ‮fdp.txt‬ build ⁦x⁩\n```");
    expect(html).toBe(codeBox("Code", `rm ${word("-rf")} fdp.txt build x`));
    // Everything else in a fence stays letter for letter.
    expect(renderMarkdown("```\n  a  <b> &amp; **c**\n```")).toBe(
      codeBox("Code", "  a  &lt;b&gt; &amp;amp; **c**"),
    );
  });

  it("shows headings in two sizes, and only where the marks are followed by words", () => {
    expect(renderMarkdown("# One #\ntext\n### Three\n#hash #tag")).toBe(
      "<h3>One</h3><p>text</p><h4>Three</h4><p>#hash #tag</p>",
    );
    expect(renderMarkdown("## <b>**x**")).toBe("<h3>&lt;b&gt;<strong>x</strong></h3>");
  });

  it("slants, strikes and nests emphasis", () => {
    expect(renderMarkdown("***a* b** and ***a** b* and **5 * 3**")).toBe(
      "<p><strong><em>a</em> b</strong> and <em><strong>a</strong> b</em> and <strong>5 * 3</strong></p>",
    );
    expect(renderMarkdown("*a* _b_ ***c*** ~~d~~ **e *f* g** *h **i***")).toBe(
      "<p><em>a</em> <em>b</em> <strong><em>c</em></strong> <del>d</del> " +
        "<strong>e <em>f</em> g</strong> <em>h <strong>i</strong></em></p>",
    );
  });

  it("leaves sums, names, faces and escaped marks alone", () => {
    for (const text of [
      "5 * 3 * 2 ** 4 ** 1",
      "snake_case_name and __init__ and MAX_SIZE_",
      "^_^ hello ^_^ -_- so -_-",
      "yay~~you~~",
      "~~ no ~~",
    ]) {
      expect(renderMarkdown(text)).toBe(`<p>${text}</p>`);
    }
    expect(renderMarkdown(">_< hi >_<")).toBe("<p>&gt;_&lt; hi &gt;_&lt;</p>");
    const escaped = renderMarkdown("\\*not\\* \\_this\\_");
    expect(escaped).not.toContain("<em>");
    expect(escaped).not.toContain("\\");
  });

  it("keeps every backslash of a path, and leaves out those that only guard a mark", () => {
    const shown = (text: string): string => wordsOf(renderMarkdown(text));
    for (const path of [
      "Delete C:\\Temp\\*.log and C:\\Users\\me\\_old\\[x]",
      "\\\\server\\share\\_new",
      'D:\\*.tmp and "d:\\_a"',
      "It is in C:\\Program Files\\_x_.",
      "%TEMP%\\*",
      "in ..\\_old or (.\\*)",
      "logs\\*.txt",
      "\\_a\\b\\_c",
    ]) {
      expect(shown(path)).toBe(path);
      expect(renderMarkdown(path)).not.toContain("<em>");
    }
    for (const [text, words] of [
      ["snake\\_case\\_name", "snake_case_name"],
      ["5\\*3 is 15, 10 %\\* more, and that is it.\\*", "5*3 is 15, 10 %* more, and that is it.*"],
      ["Note:\\* see \\[1\\] and \\~5", "Note:* see [1] and ~5"],
      ["\\# no title", "# no title"],
    ] as const) {
      expect(shown(text)).toBe(words);
    }
    // One line's path says nothing about the next line, and bold still ends after it.
    expect(shown("C:\\a\\_b\nsnake\\_case")).toBe("C:\\a\\_bsnake_case");
    expect(renderMarkdown("**C:\\Temp\\*** and **D:\\a\\**.")).toBe(
      "<p><strong>C:\\Temp\\&#42;</strong> and <strong>D:\\a\\</strong>.</p>",
    );
    expect(shown("C:\\a\\**\\*.ts and D:\\**\\*.ts")).toBe("C:\\a\\**\\*.ts and D:\\**\\*.ts");
  });

  it("puts lists inside each other, and code and further paragraphs into an item", () => {
    expect(renderMarkdown("1. a\n   - b\n   - c\n2. d")).toBe(
      "<ol><li>a<ul><li>b</li><li>c</li></ul></li><li>d</li></ol>",
    );
    expect(renderMarkdown("1. a\n   ```sh\n   ls\n     -l\n   ```\n2. b")).toBe(
      `<ol><li>a${codeBox("sh", `ls\n  ${word("-l")}`)}</li><li>b</li></ol>`,
    );
    expect(renderMarkdown("- a\n\n  more\n\n- b\n\nafter")).toBe(
      "<ul><li><p>a</p><p>more</p></li><li>b</li></ul><p>after</p>",
    );
  });

  it("keeps the numbers a list was given", () => {
    expect(renderMarkdown("1. a\n```\nx\n```\n2. b")).toBe(
      `<ol><li>a</li></ol>${codeBox("Code", "x")}<ol start="2"><li>b</li></ol>`,
    );
    expect(renderMarkdown("3. c\n2. b\n1. a")).toBe(
      '<ol start="3"><li>c</li><li value="2">b</li><li value="1">a</li></ol>',
    );
    // All written "1.", which Markdown counts up by itself.
    expect(renderMarkdown("1. a\n1. b\n1. c")).toBe("<ol><li>a</li><li>b</li><li>c</li></ol>");
  });

  it("says how many figures the longest number of a list has, when they need more room", () => {
    expect(renderMarkdown("2019. a\n2020. b")).toBe(
      '<ol start="2019" data-figures="4"><li>a</li><li>b</li></ol>',
    );
    expect(renderMarkdown("99. a\n100. b")).toContain('<ol start="99" data-figures="3">');
    expect(renderMarkdown("1. a\n12345. b")).toBe(
      '<ol data-figures="5"><li>a</li><li value="12345">b</li></ol>',
    );
    expect(renderMarkdown("98. a\n99. b")).toBe('<ol start="98"><li>a</li><li>b</li></ol>');
    const css = readFileSync(new URL("../src/renderer/src/style.css", import.meta.url), "utf8");
    expect(css).toMatch(
      /\.rich ol\[data-figures\] \{\s+padding-left: calc\(attr\(data-figures type/,
    );
  });

  it("keeps an option whole in code, and the code itself letter for letter", () => {
    const code = "zip --exclude '*.raw' a-b -r \"x\"\n\tcurl https://a.example/?q=1 | tee - x?";
    const html = renderMarkdown(`\`\`\`sh\n${code}\n\`\`\``);
    const inside = /<code>(.*)<\/code>/s.exec(html)?.[1] ?? "";
    expect(
      [...inside.matchAll(/<span class="word">(.*?)<\/span>/g)].map((found) => found[1]),
    ).toEqual(["--exclude", "a-b", "-r", "https://a.example/?q=1"]);
    expect(wordsOf(inside)).toBe(code);
  });

  it("keeps an option whole in a sentence too, and lets a word too long for a line go on", () => {
    const inside = (code: string): string =>
      /<code>(.*)<\/code>/.exec(renderMarkdown(`run \`${code}\` now`))?.[1] ?? "";
    /** The pieces of a word that a line may still end between, with `long` where text is large. */
    const pieces = (code: string, largeText = false): string[] =>
      inside(code)
        .replace(/<span class="closed( long)?">([^<]*)<\/span>/g, (_match, long, dash: string) =>
          long && largeText ? dash : dash.replace(/[-?]/g, "\u2011"),
        )
        .split(/(?<=[-?])(?=[^\s?-])/);
    const letters = (code: string): string => wordsOf(inside(code));

    for (const code of ["tar --exclude='*.raw' -x a-b plain", "what?-now x?'y'", "--b-c-d-e-f-g-h-i-j-k"]) {
      expect(pieces(code, true)).toHaveLength(1);
    }
    // Dashes that no letter follows stay together too: a `--` that stands alone, or ends a word.
    for (const code of ["npm test -- -t x", "sort file ---", "value-- > 0", "what?? now"]) {
      for (const dashes of code.match(/[-?]{2,}/g) ?? []) {
        expect(inside(code)).toContain(`<span class="closed">${dashes}</span>`);
      }
    }
    // It is read once from its start, not again from each of its dashes.
    for (const mark of "-?") {
      const drawn = `x \`${mark.repeat(32_000)}\` y`;
      expect(fastestBusyMs(() => renderMarkdown(drawn), 100)).toBeLessThan(100);
    }
    // A line drawn with dashes is wider than any line of hers, and goes on to the next.
    expect(inside("-".repeat(40))).toBe("-".repeat(40));
    // Marks that are written with several letters in the page still count as one.
    expect(pieces(`--x=${"'".repeat(15)}-y`, true)).toHaveLength(1);
    // Up to 30 letters stay whole while the text is not large; then their dashes let a line end.
    for (const code of ["NODE_OPTIONS=--max-old-space-s", "--dangerously-skip-permissions"]) {
      expect(pieces(code)).toHaveLength(1);
      expect(pieces(code, true)).toHaveLength(code.startsWith("--") ? 3 : 4);
      // Never after the dashes that an option begins with: `--` alone says nothing.
      for (const piece of pieces(code, true)) expect(piece).not.toMatch(/(?:^|[=-])-$/);
      expect(pieces(`${code}s`).length).toBeGreaterThan(1);
    }
    // A longer word goes on at its dashes, but not inside the name of the option it begins with.
    const long = `--exclude-from=/srv/${"x-".repeat(30)}end`;
    expect(pieces(long)).toHaveLength(31);
    expect(pieces(long)[0]).toMatch(/from=\/srv\/x-$/);
    expect(pieces(`https://a.example/${"x-".repeat(30)}y`)).toHaveLength(31);
    for (const code of [long, "tar --exclude='*.raw' -x", 'a "b-c" && d <e-f', "--", "- a", "-"]) {
      expect(letters(code)).toBe(code);
    }
    const css = readFileSync(new URL("../src/renderer/src/style.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.rich code \.closed \{\s+white-space: nowrap;\s+\}/);
    expect(css).toMatch(
      /:root:is\(\[data-text="130"\], \[data-text="150"\]\) \.rich code \.long \{\s+white-space: inherit;\s+\}/,
    );
    // A word wider than its line would become a box of several lines, with half of its ground.
    expect(inside(`${long} -x`)).not.toContain('class="word"');
    expect(css).not.toMatch(/\.rich code \.word|\.rich \.word/);
  });

  it("gives each line of code an element of its own, with its line end inside", () => {
    expect(renderMarkdown("```\na\n\n  b\n```")).toContain(
      '<pre><code><span class="line">a\n</span><span class="line">\n</span><span class="line">  b</span></code></pre>',
    );
    // One is there from the start: that is where the caret stands.
    expect(renderMarkdown("```sh")).toBe(codeBox("sh", ""));
    expect(renderMarkdown("```sh\n")).toBe(codeBox("sh", ""));
  });

  it("shows a task list's boxes with a word for each", () => {
    expect(renderMarkdown("- [ ] buy\n- [x] *cook*\n- [y] no")).toBe(
      '<ul><li class="task"><span class="task-mark" role="img" aria-label="Not done"></span>buy</li>' +
        '<li class="task"><span class="task-mark is-done" role="img" aria-label="Done"></span><em>cook</em></li>' +
        "<li>[y] no</li></ul>",
    );
  });

  it("shows quotes and lines, and not a face as a quote", () => {
    expect(renderMarkdown("> a **b**\n> - c\nafter\n---")).toBe(
      "<blockquote><p>a <strong>b</strong></p><ul><li>c</li></ul></blockquote><p>after</p><hr>",
    );
    expect(renderMarkdown(">w< hi")).toBe("<p>&gt;w&lt; hi</p>");
  });

  it("shows a table with its head and its columns' sides", () => {
    expect(
      renderMarkdown("| A | *B* | C |\n|:--|:-:|--:|\n| 1 | `a\\|b` | 3<br>4 |\n| <i> |\nafter"),
    ).toBe(
      '<div class="table-box"><table><thead><tr><th scope="col">A</th>' +
        '<th scope="col" class="is-centred"><em>B</em></th><th scope="col" class="num">C</th></tr></thead>' +
        '<tbody><tr><td>1</td><td class="is-centred"><code>a|b</code></td><td class="num">3<br>4</td></tr>' +
        '<tr><td>&lt;i&gt;</td><td class="is-centred"></td><td class="num"></td></tr></tbody></table></div>' +
        "<p>after</p>",
    );
    // A row with more cells than columns loses none of its words.
    expect(renderMarkdown("a|b\n-|-\n1|2|3")).toContain("<td>1</td><td>2 | 3</td>");
    // Bars alone are no table.
    expect(renderMarkdown("a | b\n1 | 2")).toBe("<p>a | b<br>1 | 2</p>");
    expect(renderMarkdown("a | b | c\n--- | ---")).not.toContain("<table");
  });

  it("names what code is written in, whatever stands there", () => {
    expect(renderMarkdown('```c++ title="<x>"\n1\n```')).toBe(codeBox("c++", "1"));
    expect(renderMarkdown('```"><img src=x>\n1\n```')).toBe(codeBox("Code", "1"));
    expect(renderMarkdown("~~~py\n```\n~~~")).toBe(codeBox("py", "```"));
    expect(renderMarkdown("````md\n```js\n```\n````")).toBe(codeBox("md", "```js\n```"));
    expect(renderMarkdown("```not a block``` here")).toBe("<p><code>not a block</code> here</p>");
  });

  it("makes a web address in the words a link too, without the full stop after it", () => {
    const html = renderMarkdown("See https://example.com/a_b_c. (Or <https://example.org/(x)>)");
    expect(html).toContain('data-href="https://example.com/a_b_c" title=');
    expect(html).toContain("</a>. (Or <a ");
    expect(html).toContain('data-href="https://example.org/(x)" title=');
    expect(html).not.toMatch(/<a href="(?!#")/);
    // What main would not open is not offered: this computer, this home, a name before an @.
    for (const address of [
      "http://localhost:3000/",
      "http://192.168.1.10:8006",
      "https://bank.example@evil.example/",
      "https://example.com/\u200Ba",
    ]) {
      expect(renderMarkdown(`at ${address} now`), address).not.toContain("<a ");
    }
  });

  it("ends a web address in the words where the sentence goes on", () => {
    const x = "https://a.example/x";
    for (const text of [
      `\u201C${x}\u201D`,
      `\u201E${x}\u201C`,
      `\u2018${x}\u2019 is it`,
      `\u00AB${x}\u00BB`,
      `${x}; then`,
      `${x}\u2026`,
      `${x}\u2014it is good`,
      `${x} \u2013 ok`,
      `${x}\u2013`,
      `${x}\u3002\u6B21`,
      `${x}\u3001\u6B21`,
      `\uFF08${x}\uFF09`,
      `\u300C${x}\u300D`,
      `${x}\u061F`,
      `**${x}**:`,
    ]) {
      const html = renderMarkdown(text);
      expect(html, text).toContain(`data-href="${x}" title="${x}"`);
      // Nothing of the sentence is lost.
      expect(wordsOf(html), text).toBe(text.replaceAll("*", ""));
    }
    // Marks that belong to an address, or to a name in it, stay.
    for (const address of [
      "https://a.example/?a=1;b=2",
      "https://fr.example/L\u2019Avare",
      "https://a.example/Bose\u2013Einstein",
      "https://ja.example/\u30B8\u30E7\u30F3\u30FB\u30EC\u30CE\u30F3",
    ]) {
      expect(renderMarkdown(`at ${address}, now`), address).toContain(`data-href="${address}"`);
    }
    expect(renderMarkdown("https://a.example/?a=1& b")).toContain(
      'data-href="https://a.example/?a=1&amp;" ',
    );
  });

  it("offers a bare address just when the main process opens it", () => {
    const opened: string[] = [];
    for (const host of [
      "a.example",
      "localhost.example",
      "local.example",
      "router.lan",
      "nas.LOCAL",
      "x.internal",
      "printer.home.arpa",
      "pc.localdomain",
      "my.localhost",
      "\uFF46\uFF4F\uFF4F.local",
      "metadata.google.internal",
      "localhost",
      "10.0.0.1",
      "169.254.169.254",
      "0x7f.1",
      "me@a.example",
    ]) {
      const address = `https://${host}/x`;
      const isOffered = renderMarkdown(`at ${address} now`).includes("<a ");
      expect(isOffered, address).toBe(sanitizeExternalOpenUrl(address) !== null);
      if (isOffered) opened.push(host);
    }
    expect(opened).toEqual(["a.example", "localhost.example", "local.example"]);
  });

  it("names the site beside a bare address written to look like another", () => {
    expect(renderMarkdown("https://www.\u0430pple.com/")).toContain(
      '<span class="link-host"> (<bdi>www.xn--pple-43d.com</bdi>)</span>',
    );
  });

  it("follows a link whose address holds round brackets, and drops its title", () => {
    const html = renderMarkdown('[a](https://en.example/Foo_(bar) "hover") b)');
    expect(html).toContain(
      'data-href="https://en.example/Foo_(bar)" title="https://en.example/Foo_(bar)"',
    );
    expect(html).toContain(" b)</p>");
    expect(html).not.toContain("hover");
  });

  it("never fetches a picture: it is a link to one", () => {
    const html = renderMarkdown(
      "![a cat](https://example.com/cat.png) ![](https://example.com/b.png)",
    );
    expect(html).not.toMatch(/<img|src=/);
    expect(html).toContain("<bdi>a cat</bdi></a>");
    expect(html).toContain("<bdi>https://example.com/b.png</bdi></a>");
  });

  it("writes no markup but its own, whatever it is given", () => {
    const html = renderMarkdown(
      [
        "# <h1 onclick=x>",
        "- [x] <li style=x>",
        "> <blockquote cite=x>",
        '| <td onload="x"> | b |',
        "|---|---|",
        "| <script>x</script> | </td></table><img src=x onerror=y> |",
        "```</code></pre><img src=x>",
        "</code></pre><img src=x>",
        "```",
        "**<b>** _<i>_ `<s>` ~~<u>~~ [<a>](https://e.example/<x>)",
      ].join("\n"),
    );
    const own =
      "p h3 h4 ul ol li a bdi span strong em del code pre blockquote div button table thead tbody tr th td br hr";
    // As a browser reads it: her own elements, and no attribute that runs, draws or fetches.
    const elements = [...read(html).querySelectorAll("*")];
    expect(elements.length).toBeGreaterThan(10);
    for (const element of elements) {
      expect(own.split(" ")).toContain(element.tagName.toLowerCase());
      for (const name of element.getAttributeNames()) {
        expect(name, element.outerHTML).not.toMatch(/^(?:on|style$|src)/i);
      }
    }
    // And as it is written: each "<" begins a whole tag of hers, whose end is the only ">" before
    // the next one. So no other "<" or ">" is left in the words.
    const [first, ...tags] = html.split("<");
    expect(first).not.toContain(">");
    expect(tags.length).toBeGreaterThan(20);
    for (const tag of tags) {
      const [inside = "", ...behind] = tag.split(">");
      expect(behind, tag).toHaveLength(1);
      expect(inside, tag).toMatch(/^\/?[a-z][a-z0-9]*(?: [a-z-]+(?:="[^"]*")?)*$/);
      expect(own.split(" ")).toContain(inside.replace("/", "").split(" ")[0]);
    }
  });

  it("takes no long time over text made to be slow", () => {
    const slow = [
      "[".repeat(20_000),
      '[a](https://x.example "'.repeat(3_000),
      `https://a.example/${"(".repeat(10_000)}${")".repeat(20_000)}`,
      "` `` ``` ".repeat(4_000),
      "**a ***b ~~c _d ".repeat(4_000),
      "*b**c ".repeat(6_000),
      "> ".repeat(20_000),
      "- ".repeat(20_000),
      `${"|".repeat(20_000)}\n${"|-".repeat(10_000)}`,
      `- a\n${"\n".repeat(50_000)}b`,
      `# a${" #".repeat(20_000)} b`,
      `\`\`\`\n${"a".repeat(100_000)} ${"-".repeat(100_000)}`,
      `https://a.example/${";".repeat(50_000)}x${";&\u2019".repeat(20_000)}`,
    ];
    const before = process.cpuUsage();
    for (const text of slow) renderMarkdown(text);
    const used = process.cpuUsage(before);
    // About 0.05 s here; a rule that goes over the text once per mark needs many seconds.
    expect((used.user + used.system) / 1e6).toBeLessThan(3);
  });
});
