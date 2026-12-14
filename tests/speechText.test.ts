import { describe, expect, it } from "vitest";
import {
  cleanForSpeech,
  readExactly,
  SentenceSplitter,
  spokenLocation,
  splitCodeBlocks,
} from "../src/core/voice/speechText.ts";

describe("cleanForSpeech", () => {
  it("removes markup and keeps the words", () => {
    expect(
      cleanForSpeech(
        "**Done**, Captain. Run `ls -la` or see [the wiki](https://wiki.archlinux.org/).",
      ),
    ).toBe("Done, Captain. Run ls -la or see the wiki.");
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

  it("leaves slash-joined words, numbers and URLs alone", () => {
    expect(readExactly("read and/or write")).toBe("read and/or write");
    expect(readExactly("TCP/IP and I/O on 12/14/2026")).toBe("TCP/IP and I/O on 12/14/2026");
    expect(readExactly("ratio 1.5/2.5 here")).toBe("ratio 1.5/2.5 here");
    expect(readExactly("v1.2/3.4")).toBe("v1.2/3.4");
    expect(readExactly("see https://example.com/a/b now")).toBe("see https://example.com/a/b now");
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
});
