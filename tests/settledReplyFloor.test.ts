/**
 * The filter that reads a reply while it is written, held against one that sees all of it at once
 * (`helpers/wholeReplyFilter.ts`): nothing that one takes out is said, wherever the stream is cut
 * and wherever the reply breaks off, and nothing it says of ordinary text is lost.
 */
import { describe, expect, it } from "vitest";
import { sayable, SettledReply, settledText } from "../src/core/voice/settledReply.ts";
import { sayableOfWhole, withLinksRead } from "./helpers/wholeReplyFilter.ts";

const wordsOf = (text: string): string[] => text.match(/[\p{L}\p{N}]+/gu) ?? [];

/** Those of `wanted` that are not among `there`, each as often as it is missing. */
function missing(wanted: readonly string[], there: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const word of there) left.set(word, (left.get(word) ?? 0) + 1);
  return wanted.filter((word) => {
    const count = left.get(word) ?? 0;
    left.set(word, count - 1);
    return count <= 0;
  });
}

function saidInParts(parts: readonly string[], keepsOwnTags = false): string {
  const reply = new SettledReply({ keepsOwnTags });
  return settledText([...parts.flatMap((part) => reply.push(part)), ...reply.end()]);
}

/** Every cut into two says the same as the whole. */
function expectSameWhereverCut(text: string): void {
  const whole = sayable(text);
  for (let at = 1; at < text.length; at += 1) {
    const cut = saidInParts([text.slice(0, at), text.slice(at)]);
    if (cut !== whole) expect({ text, at, cut }).toEqual({ text, at, cut: whole });
  }
}

const TITLES = [
  "Reuters: ceasefire talks resume",
  "System requirements",
  "Systems Engineering",
  "Tool: the album",
  "Tools for the garden",
  "Executive summary",
  "Exec order",
  "Quiet",
  "Note: read this first",
  "mood: warm",
  "On screen",
  "Event",
  "owner: Sam",
  "12:30 at the station",
  "Überblick: Wetter",
  "東京: 天気",
  "a plain title",
];
const LINKS: readonly ((title: string) => string)[] = [
  (title) => `[${title}](https://example.com/a?b=1#c)`,
  (title) => `![${title}](https://example.com/a.png "A picture")`,
  (title) => `[![${title}](https://example.com/a.svg)](https://example.com)`,
  (title) => `[${title}](mailto:sam@example.com)`,
  (title) => `[${title}](docs/guide.md)`,
  (title) => `[${title}](/start)`,
  (title) => `[${title}](#top)`,
  (title) => `[${title}][1]`,
  (title) => `[${title}][]`,
];

/** Each is spoken of in a sentence, by itself in quotes. */
const MARKS = [
  "{",
  "}",
  "[",
  "]",
  "{}",
  "[]",
  "[[",
  "{{",
  '{"',
  "[{",
  "<",
  "</",
  "<|",
  "```",
  "[SYSTEM",
  "a[0]",
  "f(x) = {x}",
];
const QUOTES = ['""', "''", "``", "„“", "“”", "«»", "「」", "()"];

const ORDINARY = [
  "It is 5 < 6 and 7 > 3, a[0] = {x}, and the set {1, 2} has [two] members.",
  "Let f(x) = [x^2 + 1] / {x - 1} for x in [0, 1). Then g = f.",
  "Sad :-{ and glad :-} or :[ and :]. Anyway: goodbye.",
  "Open C:\\Users\\sam\\{new}\\[old]\\plan.md or ~/notes/[draft].txt, then ./run.sh.",
  'It returned {"city": "Rome", "id": 3, "tags": ["a", "b"]} and no more.',
  'A list such as ["a", "b"] or [1, [2, 3]] is fine. So is [{"a": 1}, {"b": 2}].',
  'Write { "a": 1 and forget to close it. That is what happened here, and it took hours to see.',
  "Begin with { and then go on. Then more. And end with }.",
  "Das Zeichen „{“ öffnet einen Block. Danach geht es weiter.",
  "「{」という記号です。次に進みます。[メモ]も大丈夫。",
  "Type `{` or `[`, then `x = y[1]` and ``a`b``. Done.",
  "- [ ] milk\n- [x] eggs\n\n1. one\n2. two\n\nThat is all.",
  "| a | b |\n|---|---|\n| {1} | [2] |\n\nThat was the table.",
  "He said [sic] that it's [almost] done (see [Smith 2020]). Then he left.",
  "x < y, y<z and <b>bold</b> <br/> &lt;ok&gt; 100% #1 @home $5 *yes* _no_ ~maybe~.",
];

describe("ordinary text", () => {
  const texts = [
    ...ORDINARY,
    ...TITLES.flatMap((title) =>
      LINKS.map((link) => `I found ${link(title)} for you. Then decide.`),
    ),
    ...MARKS.flatMap((mark) =>
      QUOTES.flatMap((quotes) => {
        const quoted = `${quotes.slice(0, 1)}${mark}${quotes.slice(1)}`;
        return [
          `The sign ${quoted} opens a block. Then it goes on, and on. That is all.`,
          `${quoted}: that is what it said. More words follow.`,
        ];
      }),
    ),
  ];

  it("loses no word that is said by the one that sees all of it", () => {
    const lost = texts.flatMap((text) => {
      const said = wordsOf(sayable(text));
      const onThePhone = missing(wordsOf(sayableOfWhole(text)), said);
      const onTheDesktop = missing(wordsOf(sayableOfWhole(withLinksRead(text))), said);
      return onThePhone.length + onTheDesktop.length > 0
        ? [{ text, onThePhone, onTheDesktop }]
        : [];
    });
    expect(lost).toEqual([]);
  });

  it("is said the same wherever the stream is cut", () => {
    for (const text of texts) expectSameWhereverCut(text);
  });

  it("keeps every word of a link's title, and of the text about it", () => {
    for (const title of TITLES) {
      for (const link of LINKS) {
        const text = `I found ${link(title)} for you. Then decide.`;
        for (const keepsOwnTags of [false, true]) {
          expect(saidInParts([text], keepsOwnTags)).toBe(text);
          expect(saidInParts([...text], keepsOwnTags)).toBe(text);
        }
      }
    }
  });

  it("is not a link where no address follows: a tag before a bracket is a tag", () => {
    for (const tag of ["[action: waves]", "[SYSTEM secret]", "[note: secret]", "[Tools ready]"]) {
      for (const after of [
        "(softly)",
        "(secret words, e.g. this)",
        " (https://example.com)",
        "(",
      ]) {
        expect(wordsOf(saidInParts([...`Okay. ${tag}${after}`]))).toEqual(wordsOf(`Okay ${after}`));
      }
    }
    expect(saidInParts([..."Okay. [gesture: nod][smile] Yes."])).toBe("Okay.  [smile] Yes.");
  });

  it("is said at once where a quoted bracket stands", () => {
    for (const quoted of ['"{"', "`{`", "„[“", '"["']) {
      const reply = new SettledReply();
      const text = `The sign ${quoted} opens`;
      expect(settledText(reply.push(text))).toBe(text);
    }
  });
});

/** The same numbers every time. */
function randomFrom(seed: number): <T>(options: readonly T[]) => T {
  let state = seed;
  return (options) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    const option = options[Math.floor(((state >>> 8) / 2 ** 24) * options.length)];
    if (option === undefined) throw new Error("nothing to pick from");
    return option;
  };
}

/** Replies made of private blocks, some of them miscounted, with numbered words around them. */
function makeReplies(seed: number, count: number): string[] {
  const pick = randomFrom(seed);
  let words = 0;
  const open = (): string => `open${(words += 1)}`;
  const hidden = (): string => `secret${(words += 1)}`;
  const phrase = (): string =>
    pick([
      () => hidden(),
      () => `${hidden()}. ${hidden()}!`,
      () => `${hidden()} ] ${hidden()}`,
      () => `${hidden()} } ${hidden()}`,
      () => `[${hidden()}](https://example.com/${hidden()})`,
      () => `\\"${hidden()}\\", ${hidden()}`,
      () => `<b>${hidden()}</b>。${hidden()}`,
    ])();
  const value = (): string =>
    pick([
      () => `"${phrase()}"`,
      () => `["${phrase()}", "${phrase()}"]`,
      () => `{"a": ["${phrase()}"], "b": {"c": "${phrase()}"}}`,
      () => "null",
    ])();
  const call = (): string =>
    pick([
      () => `{"tool":"${hidden()}","to":["${hidden()}"],"text":"${phrase()}"}`,
      () => `{"name":"${hidden()}","arguments":${value()}}`,
      () => `{ "function" : ${value()}, "x": [${value()}, 1] }`,
      () => `{\n  "tool": "${hidden()}",\n  "arguments": ${value()}\n}`,
    ])();
  const list = (): string => `[${pick(["", " ", "\n"])}${call()}${pick(["", `, ${call()}`])}]`;
  /** With a "]" too many after one that is no part of a string. */
  const miscounted = (json: string): string => {
    const ends = [...json.matchAll(/"(?:\\.|[^"\\])*"|\]/g)].filter(([found]) => found === "]");
    const inner = ends.map(({ index }) => index).filter((at) => at < json.length - 1);
    if (inner.length === 0) return json;
    const at = pick(inner);
    return `${json.slice(0, at)}]${json.slice(at)}`;
  };
  const block = (): string =>
    pick([
      call,
      list,
      () => miscounted(call()),
      () => miscounted(list()),
      () => miscounted(miscounted(list())),
      () => `[SYSTEM: ${hidden()} [${hidden()}. ${hidden()}] ${hidden()}]`,
      () => `[OWNER: ${call()} ${hidden()}]`,
      () => `[note: [mood:warm] ${hidden()}]`,
      () => `[Toolbox ${hidden()} ${hidden()}]`,
      () => `[action: ${hidden()}](${pick(["softly", "no address", "1"])})`,
      () => `<think>${phrase()} ${pick(["", '{"a', "[x", "<tool_call>"])}</think>`,
      () => `<tool_call>${call()}</tool_call>`,
      () => `<function_call>${phrase()}</function_call>`,
      () => `<<SYS>>${hidden()}. ${hidden()}<</SYS>>`,
      () => `\`\`\`json\n${call()}\n\`\`\``,
      () => ` mcp:server.${hidden()} `,
    ])();
  const prose = (): string =>
    pick([
      () => `${open()} ${open()}, ${open()}.`,
      () => `[System ${open()}](https://example.com/x). ${open()}`,
      () => `"{" ${open()}. ${open()}`,
      () => `"[" ${open()}`,
      () => `{"a": "${open()}"} ${open()}`,
      () => `「${open()}」${open()}。`,
      () => `\n- [${open()}] ${open()}\n- ${open()}\n`,
      () => `${open()} < ${open()} :-{ ${open()}`,
    ])();
  return Array.from({ length: count }, () => {
    words = 0;
    const parts = Array.from({ length: pick([1, 2, 3, 4]) }, () => pick([block, prose])());
    return `${parts.join(pick([" ", "\n"]))} ${open()}.`;
  });
}

describe("replies with private blocks in them", () => {
  it("say nothing private and lose no other word, however the blocks are miscounted", () => {
    for (const text of makeReplies(1, 1_500)) {
      const said = sayable(text);
      if (said.includes("secret")) expect({ text, said }).toBe("nothing private");
      const wanted = wordsOf(sayableOfWhole(text)).filter((word) => word.startsWith("open"));
      expect({ text, lost: missing(wanted, wordsOf(said)) }).toEqual({ text, lost: [] });
    }
  });

  it("say the same wherever the stream is cut, and nothing private wherever it breaks off", () => {
    for (const text of makeReplies(2, 200)) {
      expectSameWhereverCut(text);
      for (let at = 1; at < text.length; at += 1) {
        const broken = text.slice(0, at);
        const said = wordsOf(sayable(broken)).filter((word) => word.startsWith("sec"));
        // "[Toolbox x" without its end is a tag to neither.
        const extra = missing(said, wordsOf(sayableOfWhole(broken)));
        if (extra.length > 0) expect({ broken, extra }).toEqual({ broken, extra: [] });
      }
    }
  });

  it("say no word that the one that sees all of it takes out, in any mix of marks", () => {
    const pick = randomFrom(3);
    // Without links, and without marks that swallow all that follows when they are never closed:
    // the one that reads along ends such a block with the one around it.
    const marks =
      `" ' \` ( ) „ “ [ ] [ ] { } ]( ](softly) [SYSTEM [EXEC [GBNF] [mcp10_bypass [OWNER: [[happy]] ` +
      `[mood:warm] [sigh] [event] \`\`\` <<SYS>> <</SYS>> <|im_start|> <| |> </think> </tool_call> ` +
      `{"tool":" {"name":" {"a": "arguments": "," "} "] : , . \\ mcp:srv.tool`;
    const pieces = [
      ...marks.split(" "),
      "[SYSTEM ",
      "[Tools ",
      "[note: ",
      "[x: ",
      "\n",
      "```json\n",
    ];
    for (let round = 0; round < 6_000; round += 1) {
      let text = "";
      for (let left = pick([3, 6, 9, 12]); left > 0; left -= 1) {
        text += pick([false, false, true]) ? `w${text.length} ` : pick(pieces);
      }
      const said = wordsOf(sayable(text)).filter((word) => /^w\d+$/.test(word));
      const extra = missing(said, wordsOf(sayableOfWhole(text)));
      if (extra.length > 0) expect({ text, extra }).toEqual({ text, extra: [] });
    }
  });
});
