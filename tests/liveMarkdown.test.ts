import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Document, type HTMLElement, Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markdownBlocks, oneLineEnd, renderMarkdown } from "../src/renderer/src/markdown.ts";

interface LiveMarkdown {
  show(text: string): void;
}

/** The page's own module. It is typed for a browser, which the tests are not checked with. */
const { LiveMarkdown, copyCodeIn, plainWords } = (await import(
  fileURLToPath(new URL("../src/renderer/src/liveMarkdown.ts", import.meta.url))
)) as {
  LiveMarkdown: new (into: HTMLElement) => LiveMarkdown;
  copyCodeIn(container: HTMLElement, copy: (code: string) => void): void;
  plainWords(reply: HTMLElement): string;
};

let page: Document;
let view: Window;
let reply: HTMLElement;

beforeEach(() => {
  view = new Window();
  page = view.document;
  vi.stubGlobal("window", view);
  vi.stubGlobal("document", page);
  vi.stubGlobal("Text", view.Text);
  vi.stubGlobal("HTMLElement", view.HTMLElement);
  reply = page.createElement("div");
  page.body.append(reply);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** What the page holds when the whole text is drawn at once. */
function drawnAtOnce(text: string): string {
  const whole = page.createElement("div");
  whole.innerHTML = renderMarkdown(text);
  return whole.innerHTML;
}

/** Shows `text` as it grows by `step` letters at a time, comparing with a full drawing at each. */
function stream(live: LiveMarkdown, text: string, step = 1): void {
  for (let end = step; end < text.length + step; end += step) {
    const part = text.slice(0, end);
    live.show(part);
    expect(reply.innerHTML, JSON.stringify(part)).toBe(drawnAtOnce(part));
  }
}

const REPLY = [
  "Saturday came to **76 €**, so *24 €* under your limit:",
  "",
  "| What | When | Paid |",
  "|---|:-:|--:|",
  "| Coffee | 09:40 | 12 € |",
  "| Parking | all day | 64 € |",
  "",
  "## What now",
  "1. Open [the page](https://example.com/a_b)",
  "   - with `ctrl`",
  "   - or not",
  "2. Run",
  "   ```sh",
  "   ls -la | grep <x>",
  "   ```",
  "",
  "3. Done",
  "",
  "- [x] one",
  "- [ ] two",
  "",
  "> quoted",
  "> - in it",
  "",
  "---",
  "Last words\r\nand https://example.org/x.",
].join("\n");

describe("LiveMarkdown", () => {
  it("shows at every letter what drawing the whole text at once would show", () => {
    stream(new LiveMarkdown(reply), REPLY);
  });

  it("does so for any text, however it is cut", () => {
    const pieces = [
      ..."\n \t-*_~`|#>.)[]1aé&<\"'\\\r",
      ..."\n\n\n",
      "\n\n",
      "- ",
      "1. ",
      "2) ",
      "    ",
      "---",
      "**",
      "```",
      "\n```\n",
      "> ",
      "## ",
      "| a | b |",
      "\n|---|---|\n",
      "[x] ",
      "[x](https://a.example/b)",
      "https://a.example/b",
      "![p](https://a.example/c.png)",
      "\u202E",
      "\uE000",
    ];
    let seed = 7;
    const under = (count: number): number => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return Math.floor((seed / 2 ** 32) * count);
    };
    const live = new LiveMarkdown(reply);
    for (let run = 0; run < 150; run += 1) {
      let text = "";
      for (let added = 0; added < 25; added += 1) {
        for (let more = under(3); more >= 0; more -= 1) text += pieces[under(pieces.length)] ?? "";
        live.show(text);
        const shown = reply.innerHTML;
        expect(shown, JSON.stringify(text)).toBe(drawnAtOnce(text));
      }
    }
  });

  it("starts again when the text is another one, and empties", () => {
    const live = new LiveMarkdown(reply);
    live.show("one\n\ntwo");
    live.show("one");
    expect(reply.innerHTML).toBe("<p>one</p>");
    live.show("");
    expect(reply.innerHTML).toBe("");
    live.show("# new");
    expect(reply.innerHTML).toBe("<h3>new</h3>");
  });

  it("keeps the elements of what is finished, and the letters of what goes on", () => {
    const live = new LiveMarkdown(reply);
    live.show("First.\n\n```sh\nls\n```\n\n- one\n- two\n\nNow");
    const [first, code, list, now] = [...reply.children];
    const one = list?.firstElementChild;
    const letters = now?.firstChild;
    live.show("First.\n\n```sh\nls\n```\n\n- one\n- two\n\nNow more\n\nand");
    expect(reply.children[0]).toBe(first);
    expect(reply.children[1]).toBe(code);
    expect(reply.children[2]).toBe(list);
    expect(reply.children[2]?.firstElementChild).toBe(one);
    expect(reply.children[3]).toBe(now);
    expect(now?.firstChild).toBe(letters);
    expect(now?.textContent).toBe("Now more");
  });

  it("keeps the rows of a table and the letters of code that are still growing", () => {
    const live = new LiveMarkdown(reply);
    live.show("| a | b |\n|---|---|\n| 1 | 2 |");
    const row = reply.querySelector("tbody tr");
    live.show("| a | b |\n|---|---|\n| 1 | 2 |\n| 3");
    expect(reply.querySelector("tbody tr")).toBe(row);
    expect(reply.querySelectorAll("tbody tr")).toHaveLength(2);

    live.show("```\nab");
    const letters = reply.querySelector("code")?.firstChild;
    const copy = reply.querySelector(".code-copy");
    live.show("```\nabc\nd");
    expect(reply.querySelector("code")?.firstChild).toBe(letters);
    expect(reply.querySelector(".code-copy")).toBe(copy);
    expect(letters?.textContent).toBe("abc\nd");
  });

  it("reads no more again at the end of a long reply than at its start", () => {
    const part = "Some words about it.\n\n1. one\n2. two\n\n```js\nlet a;\n```\n\n";
    const again = (parts: number): number => {
      const text = oneLineEnd(part.repeat(parts) + "Last words");
      return text.length - markdownBlocks(text).resume;
    };
    expect(again(1)).toBeLessThan(part.length);
    expect(again(500)).toBe(again(1));
  });
});

describe("copyCodeIn", () => {
  it("copies the block's code to the letter, also of a block that comes later, and says so", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", Object.assign(view, { setTimeout: globalThis.setTimeout }));
    const copied: string[] = [];
    copyCodeIn(reply, (code) => copied.push(code));
    const live = new LiveMarkdown(reply);
    live.show("```sh\necho '<a>' && ls\n  -l\n```\n\n```py\nx = 1");
    const [first, second] = reply.querySelectorAll<HTMLElement>(".code-copy");
    first?.click();
    second?.click();
    expect(copied).toEqual(["echo '<a>' && ls\n  -l", "x = 1"]);
    expect(second?.textContent).toBe("Copied");
    // More of the block arrives while the button says so: it is not taken back.
    live.show("```sh\necho '<a>' && ls\n  -l\n```\n\n```py\nx = 12");
    expect(second?.isConnected).toBe(true);
    expect(second?.textContent).toBe("Copied");
    vi.runAllTimers();
    expect(second?.textContent).toBe("Copy");
    reply.querySelector("code")?.click();
    expect(copied).toHaveLength(2);
  });
});

describe("plainWords", () => {
  it("gives the words without buttons and labels, one line for each part", () => {
    new LiveMarkdown(reply).show(
      "# Costs\nOne\ntwo\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] c\n- d\n\n```sh\nls\n```",
    );
    expect(plainWords(reply)).toBe("Costs\nOne\ntwo\na, b\n1, 2\nDone: c\nd\nls");
    expect(reply.querySelector(".code-copy")?.textContent).toBe("Copy");
  });
});

describe("the caret", () => {
  const css = readFileSync(new URL("../src/renderer/src/style.css", import.meta.url), "utf8");

  it("stands still for who asked for less motion, wherever it stands", () => {
    expect(css.match(/animation: [^;]*\bcaret 1s/g)).toEqual([
      "animation: var(--caret-blinks, caret 1s",
    ]);
    const calm = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(calm).toMatch(/^@media[^@]*?\.reply \{\s+--caret-blinks: none;\s+\}/);
  });
});
