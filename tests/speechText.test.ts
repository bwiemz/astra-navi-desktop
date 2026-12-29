import { describe, expect, it } from "vitest";
import { ensureSingleLeadingMoodTag, formatDeterministicVoiceAndPlainReply } from "../src/core/moodGrammarFormatter.ts";
import { sayable } from "../src/core/voice/settledReply.ts";
import {
  cleanForSpeech,
  countSpokenProseSentences,
  hasEchoedAppMarker,
  hasSpokenInlineMarkup,
  parseProsodyScript,
  readExactly,
  sanitizeSpokenReply,
  SentenceSplitter,
  spokenLocation,
  splitCodeBlocks,
  stripEchoedAppMarkers,
  writtenOutLineFor,
} from "../src/core/voice/speechText.ts";

describe("cleanForSpeech", () => {
  it("removes markup and keeps the words", () => {
    expect(
      cleanForSpeech(
        "**Done**, Captain. Run `ls -la` or see [the wiki](https://wiki.archlinux.org/).",
      ),
    ).toBe("Done, Captain. Run ls -la or see the wiki.");
  });

  it("says the title of a link, also where it looks like a tag", () => {
    for (const title of ["Quiet", "whisper", "pause 3s", "mood:warm", "Reuters: talks resume"]) {
      for (const link of [
        `[${title}](https://example.com/a)`,
        `![${title}](https://example.com/a.png)`,
        `[![${title}](https://example.com/a.svg)](https://example.com)`,
      ]) {
        expect(cleanForSpeech(`See ${link} now.`)).toBe(`See ${title} now.`);
        expect(parseProsodyScript(`See ${link} now.`)).toMatchObject({
          speakText: `See ${title} now.`,
          hints: [],
          pausesMs: [],
        });
      }
      expect(cleanForSpeech(`See [${title}](#top) and [${title}][1].`)).toBe(
        `See ${title} (top) and ${title} [1].`,
      );
    }
    expect(cleanForSpeech("a[0][1] and [quiet] [sigh](softly) that.")).toBe(
      "a[0][1] and (softly) that.",
    );
  });

  it("drops code blocks, mood tags, bare links, list markers and emoji", () => {
    expect(
      cleanForSpeech("[[happy]] Here:\n```sh\nrm -rf /\n```\n- one\n2. two https://example.com 🎉"),
    ).toBe("Here: one two a link");
  });

  it("says a file's name instead of its whole path", () => {
    expect(cleanForSpeech("Saved to /home/dev/Documents/AI-chan/notes.md for you.")).toBe(
      "Saved to notes.md for you.",
    );
  });

  it("says a relative path's file name, not its first folder run into it", () => {
    expect(cleanForSpeech("The error is in src/core/brain.ts at line 12.")).toBe(
      "The error is in brain.ts at line 12.",
    );
    expect(cleanForSpeech("Open `./src/main/index.ts` first.")).toBe("Open index.ts first.");
    expect(cleanForSpeech("It failed at /repo/src/brain.ts:2775.")).toBe(
      "It failed at brain.ts:2775.",
    );
  });

  it("leaves dates, fractions and two-word slashes as they are", () => {
    expect(cleanForSpeech("It was due on 12/14/2026.")).toBe("It was due on 12/14/2026.");
    expect(cleanForSpeech("Add 1/2 cup, and/or a pinch.")).toBe("Add 1/2 cup, and/or a pinch.");
    expect(cleanForSpeech("It speaks TCP/IP/UDP.")).toBe("It speaks TCP/IP/UDP.");
  });
});

describe("SentenceSplitter", () => {
  it("hands out sentences as they complete, however the text is chunked", () => {
    const splitter = new SentenceSplitter();
    const text = "Hello Captain! AI-chan checked. Kdenlive is not installed, sadly. Shall I?";
    const spoken: string[] = [];
    for (const char of text) spoken.push(...splitter.push(char));
    expect(spoken).toEqual([
      "Hello Captain!",
      "AI-chan checked.",
      "Kdenlive is not installed, sadly.",
    ]);
    expect(splitter.flush()).toEqual(["Shall I?"]);
  });

  it("does not split on decimals or common abbreviations", () => {
    const splitter = new SentenceSplitter();
    expect(splitter.push("It is 3.5 GB, e.g. quite big. ")).toEqual([
      "It is 3.5 GB, e.g. quite big.",
    ]);
  });

  it("splits Japanese and Chinese, which put no space after a sentence", () => {
    const splitter = new SentenceSplitter();
    const spoken: string[] = [];
    for (const char of "艦長！五時間もデバッグしてるの？愛ちゃんに見せて。「休憩だよ！」と言った。") {
      spoken.push(...splitter.push(char));
    }
    spoken.push(...splitter.flush());
    expect(spoken).toEqual([
      "艦長！",
      "五時間もデバッグしてるの？",
      "愛ちゃんに見せて。",
      "「休憩だよ！」",
      "と言った。",
    ]);
    const chinese = new SentenceSplitter();
    expect([...chinese.push("舰长，你好！爱酱在这里。"), ...chinese.flush()]).toEqual([
      "舰长，你好！",
      "爱酱在这里。",
    ]);
  });

  it("skips a code block even when it arrives in pieces", () => {
    const splitter = new SentenceSplitter();
    const spoken = [
      ...splitter.push("Run this.\n```sh\npacman -S "),
      ...splitter.push("kdenlive\necho done.\n```\nThen tell me. "),
      ...splitter.flush(),
    ];
    expect(spoken).toEqual(["Run this.", "Then tell me."]);
  });

  it("says nothing for text with no words in it", () => {
    const splitter = new SentenceSplitter();
    expect([...splitter.push("[[smug]] \n---\n"), ...splitter.flush()]).toEqual([]);
  });

  it("starts clean after a flush", () => {
    const splitter = new SentenceSplitter();
    splitter.push("```\nunclosed code");
    splitter.flush();
    expect([...splitter.push("Hello again. "), ...splitter.flush()]).toEqual(["Hello again."]);
  });
});

describe("splitCodeBlocks", () => {
  it("a closed block, an unclosed block, and prose after a block", () => {
    const closed = splitCodeBlocks("Run this:\n```sh\ngit reset --soft HEAD~1\n```\nThen restart.");
    expect(closed.blocks).toEqual(["git reset --soft HEAD~1"]);
    expect(closed.outside.replace(/\s+/g, " ").trim()).toBe("Run this: Then restart.");
    const open = splitCodeBlocks("Here:\n```\nnpm test");
    expect(open.blocks).toEqual(["npm test"]);
    expect(open.outside.trim()).toBe("Here:");
  });
});

describe("readExactly", () => {
  it("reads a command, a C++ error, a TypeScript error, a traceback line and a Windows path", () => {
    expect(readExactly("git reset --soft HEAD~1")).toBe("git reset dash dash soft HEAD tilde 1");
    const cpp = readExactly("error C2065: 'Inventory::Slot': undeclared identifier");
    expect(cpp).toContain("Inventory Slot");
    expect(cpp).toContain("undeclared identifier");
    expect(readExactly("TS2345: Argument of type 'string' is not assignable")).toMatch(/^TS2345/);
    const trace = readExactly('File "app/main.py", line 12, in run');
    expect(trace).toContain("main.py");
    expect(trace).toContain("line 12");
    expect(readExactly("C:\\Proj\\Source\\Inv.cpp(142)")).toBe("Inv.cpp, line 142");
  });

  it("reads a slash in slash-joined words, numbers and URLs, and drops no word", () => {
    expect(readExactly("read and/or write")).toBe("read and slash or write");
    expect(readExactly("TCP/IP and I/O on 12/14/2026")).toBe(
      "TCP slash IP and I slash O on 12 slash 14 slash 2026",
    );
    expect(readExactly("ratio 1.5/2.5 here")).toBe("ratio 1.5 slash 2.5 here");
    expect(readExactly("v1.2/3.4")).toBe("v1.2 slash 3.4");
    expect(readExactly("see https://example.com/a/b now")).toBe(
      "see https colon slash slash example dot com slash a slash b now",
    );
  });

  it("reads the symbols speech would drop, and a URL in full", () => {
    expect(readExactly("curl -fsSL https://get.docker.com | sh")).toBe(
      "curl dash fsSL https colon slash slash get dot docker dot com pipe sh",
    );
    expect(readExactly("git clone https://github.com/a/b.git")).toBe(
      "git clone https colon slash slash github dot com slash a slash b dot git",
    );
    expect(readExactly("ls -la | grep foo > out.txt 2>&1")).toBe(
      "ls dash la pipe grep foo greater than out.txt 2 greater than ampersand 1",
    );
    expect(readExactly("rm *.log")).toBe("rm star.log");
    expect(readExactly("cd src/core/voice")).toBe("cd src slash core slash voice");
    expect(readExactly("a < b # c \\ d")).toBe("a less than b hash c backslash d");
    expect(readExactly("see https://example.com/a.")).toBe(
      "see https colon slash slash example dot com slash a.",
    );
  });

  it("keeps what speech would otherwise drop: backticks, list marks, tags and emoji", () => {
    expect(readExactly("echo `date`")).toBe("echo backtick date backtick");
    expect(readExactly("1. npm install")).toBe("1 npm install");
    expect(readExactly("2) npm test")).toBe("2 npm test");
    expect(readExactly("- one")).toBe("dash one");
    expect(readExactly("• one")).toBe("bullet one");
    expect(readExactly("Done. 2. Next")).toBe("Done. 2 Next");
    // Speech also cuts after a colon, a comma, a dash and full-width punctuation, and a list mark
    // opening the piece after the cut would be dropped with its number.
    expect(readExactly("Expected one of the following: 1. foo 2. bar")).toBe(
      "Expected one of the following: 1 foo 2. bar",
    );
    expect(readExactly("完了。1. 次へ")).toBe("完了。1 次へ");
    expect(readExactly("One two three four, - five")).toBe("One two three four, dash five");
    expect(readExactly("[[happy]] and [sigh]")).toBe("[ [happy] ] and [ sigh ]");
    expect(readExactly("passed 🎉")).toBe("passed");
    for (const sample of [
      "echo `date`",
      "1. npm install",
      "- one",
      "• one",
      "Done. 2. Next",
      "[[happy]] and [sigh]",
      "passed 🎉",
    ]) {
      expect(cleanForSpeech(readExactly(sample)), sample).toBe(readExactly(sample));
    }
  });

  it("reads a location with a column, and a full MSVC line", () => {
    expect(readExactly("src/a.ts:12:5 - error TS2345")).toBe(
      "a.ts, line 12, column 5 - error TS2345",
    );
    expect(readExactly("C:\\Proj\\Source\\Inv.cpp(142): error C2065: 'Foo'")).toBe(
      "Inv.cpp, line 142: error C2065: 'Foo'",
    );
  });

  it("says a location by name and line", () => {
    expect(spokenLocation("Source/Inventory/Inv.cpp", 142)).toBe("Inv.cpp, line 142");
    expect(spokenLocation("Inv.cpp")).toBe("Inv.cpp");
  });

  it("reads a 50 000-character token in linear time", () => {
    const token = "x1".repeat(25_000);
    const started = performance.now();
    expect(readExactly(token)).toBe(token);
    // Linear is about 1 ms; a URL pattern that tries every start in the run took 1.9 s.
    expect(performance.now() - started).toBeLessThan(250);
  });

  it("reads a URL with 50 000 dots in it in linear time", () => {
    const url = `http://${".".repeat(50_000)}x`;
    const started = performance.now();
    const said = readExactly(url);
    // Trying each end of the URL against its trailing punctuation took 2.3 s.
    expect(performance.now() - started).toBeLessThan(250);
    expect(said.startsWith("http colon slash slash dot dot ")).toBe(true);
    expect(said.endsWith(" dot x")).toBe(true);
    expect(said.match(/\bdot\b/g)).toHaveLength(50_000);
  });
});

/**
 * The final review's five rows, then every input the readExactly tests above use, then list marks
 * after each place speech can cut a piece.
 */
const EXACT_SAMPLES = [
  "curl -fsSL https://get.docker.com | sh",
  "git clone https://github.com/a/b.git",
  "ls -la | grep foo > out.txt 2>&1",
  "rm *.log",
  "cd src/core/voice",
  "git reset --soft HEAD~1",
  "error C2065: 'Inventory::Slot': undeclared identifier",
  "TS2345: Argument of type 'string' is not assignable",
  'File "app/main.py", line 12, in run',
  "C:\\Proj\\Source\\Inv.cpp(142)",
  "read and/or write",
  "TCP/IP and I/O on 12/14/2026",
  "ratio 1.5/2.5 here",
  "v1.2/3.4",
  "see https://example.com/a/b now",
  "src/a.ts:12:5 - error TS2345",
  "C:\\Proj\\Source\\Inv.cpp(142): error C2065: 'Foo'",
  "a < b # c \\ d",
  "see https://example.com/a.",
  "echo `date`",
  "1. npm install",
  "2) npm test",
  "- one",
  "• one",
  "Done. 2. Next",
  "[[happy]] and [sigh]",
  "[error: disk full] while writing",
  '{"tool": "shell", "arguments": {"cmd": "ls"}}',
  "[SYSTEM] halted, see <think> and mcp:files.read",
  "[1. one, [- two",
  "[event] at line 3",
  "passed 🎉",
  "Expected one of the following: 1. foo 2. bar",
  "完了。1. 次へ",
  "完了。 1. 次へ",
  "完了！1. 次",
  "「完了。」1. 次",
  "これは長い文です、1. 次へ",
  "注意してください：1. 次へ",
  "Steps to follow now: 1) open 2) close",
  "Run it right now — 2. then stop",
  "One two three four, - five",
  "One two three four; • five",
];

/**
 * What a Speaker says of `text` given to `say`: its splitter, with the Speaker's own options, cuts
 * the text into pieces, and each piece is cleaned again before it is synthesized.
 */
function spokenBySpeaker(text: string): string[] {
  const splitter = new SentenceSplitter({ firstClauseFlush: true, preserveProsodyTags: true });
  return [...splitter.push(text), ...splitter.flush()].map((piece) => cleanForSpeech(piece));
}

describe("readExactly is final", () => {
  it.each(EXACT_SAMPLES)("speech cleans nothing more out of the read-out of %s", (sample) => {
    const said = readExactly(sample).replace(/\s+/g, " ").trim();
    expect(cleanForSpeech(readExactly(sample)).replace(/\s+/g, " ").trim()).toBe(said);
  });

  it.each(EXACT_SAMPLES)("nothing in the read-out of %s is taken for a private part", (sample) => {
    expect(sayable(readExactly(sample))).toBe(readExactly(sample));
    // Every word of it is there, whatever it looked like.
    for (const word of ["disk", "shell", "halted", "files", "two", "event"]) {
      if (sample.includes(word)) expect(readExactly(sample)).toContain(word);
    }
  });

  it.each(EXACT_SAMPLES)("a Speaker says every part of the read-out of %s, in order", (sample) => {
    const said = readExactly(sample);
    const pieces = spokenBySpeaker(said);
    // Pieces are trimmed, and CJK has no space at a cut, so spacing alone may differ.
    expect(pieces.join("").replace(/\s+/g, "")).toBe(said.replace(/\s+/g, ""));
    expect(pieces.join(" ").match(/[\p{L}\p{N}]+/gu)).toEqual(said.match(/[\p{L}\p{N}]+/gu));
  });
});

describe("writtenOutLineFor", () => {
  it("follows her language, name and voice perspective", () => {
    expect(writtenOutLineFor("en", "", true)).toBe("Astra has written it out for you.");
    expect(writtenOutLineFor("en", "Astra Navi", true)).toBe("Astra has written it out for you.");
    expect(writtenOutLineFor("en", " Nova ", true)).toBe("Nova has written it out for you.");
    expect(writtenOutLineFor("en", "Nova", false)).toBe("I've written it out for you.");
    expect(writtenOutLineFor("ja", "", true)).toBe("アストラが書いておいたよ。");
    expect(writtenOutLineFor("ja", "Astra Navi", true)).toBe("アストラが書いておいたよ。");
    expect(writtenOutLineFor("ja", "Nova", true)).toBe("Novaが書いておいたよ。");
    expect(writtenOutLineFor("ja", "Nova", false)).toBe("書いておいたよ。");
    expect(writtenOutLineFor("zh", "", true)).toBe("阿斯特拉已经写出来了。");
    expect(writtenOutLineFor("zh", "Astra", true)).toBe("阿斯特拉已经写出来了。");
    expect(writtenOutLineFor("zh", "Nova", true)).toBe("Nova已经写出来了。");
    expect(writtenOutLineFor("zh", "Nova", false)).toBe("我已经写出来了。");
  });

  it("never mentions the screen", () => {
    for (const language of ["en", "ja", "zh"] as const) {
      for (const name of ["", "Astra Navi", "Nova"]) {
        for (const thirdPerson of [true, false]) {
          expect(writtenOutLineFor(language, name, thirdPerson)).not.toMatch(/screen|画面|屏幕/i);
        }
      }
    }
  });
});

describe("spoken reply sanitizer (hasSpokenInlineMarkup & sanitizeSpokenReply)", () => {
  it("lifts multi-token inline commands into a trailing fenced block while stripping backticks from bare identifiers", () => {
    const raw =
      "Use `git reset --soft HEAD~1` to keep your changes staged, and check `maxSlots` after.";
    expect(hasSpokenInlineMarkup(raw)).toBe(true);
    const cleaned = sanitizeSpokenReply(raw);
    const parts = splitCodeBlocks(cleaned);
    expect(parts.outside).not.toContain("`");
    expect(parts.outside).not.toContain("--soft");
    expect(parts.outside).toContain("maxSlots");
    expect(parts.blocks).toEqual(["git reset --soft HEAD~1"]);
  });

  it("strips inline markdown and list markers outside fenced blocks while leaving clean speech untouched", () => {
    const bulleted = "**Done**, Captain!\n- First check the logs\n- Then restart";
    expect(hasSpokenInlineMarkup(bulleted)).toBe(true);
    const sanitized = sanitizeSpokenReply(bulleted);
    expect(sanitized).not.toContain("**");
    expect(sanitized).not.toMatch(/^-\s/m);

    const plain = "Astra checked the logs and everything looks steady, Captain.";
    expect(hasSpokenInlineMarkup(plain)).toBe(false);
    expect(sanitizeSpokenReply(plain)).toBe(plain);
  });

  it("trims excess spoken prose sentences beyond maxProseSentences while preserving trailing fenced code blocks", () => {
    const fourSents =
      "Oh, grey cats! They're elegant little ghosts. How about Slate or Smokey? Or Nimbus like the clouds.";
    expect(countSpokenProseSentences(fourSents)).toBe(4);
    const trimmed = sanitizeSpokenReply(fourSents, { maxProseSentences: 3 });
    expect(countSpokenProseSentences(trimmed)).toBe(3);
    expect(trimmed).toBe(
      "Oh, grey cats! They're elegant little ghosts. How about Slate or Smokey?",
    );

    const withFence =
      "First sentence. Second sentence. Third sentence. Fourth sentence.\n\n```sh\ngit reset --soft HEAD~1\n```";
    const trimmedFence = sanitizeSpokenReply(withFence, { maxProseSentences: 3 });
    const parts = splitCodeBlocks(trimmedFence);
    expect(countSpokenProseSentences(parts.outside)).toBe(3);
    expect(parts.blocks).toEqual(["git reset --soft HEAD~1"]);
  });

  it("strips echoed internal app markers and truncates hallucinated next-turn clock blocks", () => {
    const clockLeak =
      "阿斯特拉！这是个常用习语。\n\nCaptain: [ship's clock] Thursday 17 December 2026, 15:00 (afternoon)";
    expect(hasEchoedAppMarker(clockLeak)).toBe(true);
    expect(stripEchoedAppMarkers(clockLeak)).toBe("阿斯特拉！这是个常用习语。");

    const voiceLeak =
      'Astra will hold this task while you sleep. [voice] "Your health comes first."';
    expect(hasEchoedAppMarker(voiceLeak)).toBe(true);
    expect(stripEchoedAppMarkers(voiceLeak)).toBe(
      'Astra will hold this task while you sleep. "Your health comes first."',
    );

    const normal = "Plain companion reply with [normal brackets] untouched.";
    expect(hasEchoedAppMarker(normal)).toBe(false);
    expect(stripEchoedAppMarkers(normal)).toBe(normal);
  });

  it("takes no time over the thousands of empty lines of a model that is stuck", () => {
    const empty = "\n".repeat(4_000);
    const began = performance.now();
    // Neither ends the way the patterns look for, so every way to read the lines was tried.
    const said = `[voice] All done.${empty}Good night.`;
    expect(stripEchoedAppMarkers(said)).toContain("Good night.");
    expect(ensureSingleLeadingMoodTag(`[[happy]] All done.${empty}Good night.`).text).toContain("Good night.");
    expect(formatDeterministicVoiceAndPlainReply(said).text).toContain("Good night.");
    expect(performance.now() - began).toBeLessThan(3_000);

    // What follows the empty lines is cut off as before.
    expect(stripEchoedAppMarkers(`Done.\r\n\r\n \n\nCaptain: [voice] And now?`)).toBe("Done.");
  });
});
