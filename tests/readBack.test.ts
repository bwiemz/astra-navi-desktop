import { describe, expect, it } from "vitest";
import { readBackAsk, ReadBackMemory } from "../src/core/voice/readBack.ts";

describe("readBackAsk", () => {
  it("asks it understands", () => {
    expect(readBackAsk("read me the exact error")).toBe("error");
    expect(readBackAsk("Read me the error, please.")).toBe("error");
    expect(readBackAsk("read me the exact message")).toBe("error");
    expect(readBackAsk("read me the command")).toBe("command");
    expect(readBackAsk("read me the exact command")).toBe("command");
    expect(readBackAsk("read it out")).toBe("any");
    expect(readBackAsk("read it out exactly")).toBe("any");
    expect(readBackAsk("what does it say exactly")).toBe("any");
  });

  it("words it leaves to the model", () => {
    for (const said of [
      "read me the news",
      "read my email",
      "what does the error mean",
      "read the file",
      "can you read this page",
    ]) {
      expect(readBackAsk(said), said).toBeNull();
    }
  });

  it("asks it understands in Japanese and Chinese", () => {
    for (const [said, want] of [
      ["エラーをそのまま読んで", "error"],
      ["エラーメッセージを読み上げてください。", "error"],
      ["そのエラー、正確に読んで", "error"],
      ["エラー読んで", "error"],
      ["コマンドを読み上げて", "command"],
      ["そのままよみあげてくれる？", "any"],
      ["正確に読んでください", "any"],
      ["读一下错误", "error"],
      ["请把报错原样读出来", "error"],
      ["把錯誤讀出來", "error"],
      ["念一下那个命令", "command"],
      ["帮我读出来", "any"],
      ["原样读一下", "any"],
    ] as const) {
      expect(readBackAsk(said), said).toBe(want);
    }
  });

  it("Japanese and Chinese words it leaves to the model", () => {
    for (const said of [
      "読んで",
      "メールを読んで",
      "ニュースを読み上げて",
      "このファイルを読んで",
      "エラーの意味を教えて",
      "读一下",
      "读一下新闻",
      "把这个文件读出来",
      "这个错误是什么意思",
    ]) {
      expect(readBackAsk(said), said).toBeNull();
    }
  });
});

function memory(): { m: ReadBackMemory; clock: { t: number } } {
  const clock = { t: 0 };
  return { m: new ReadBackMemory({ now: () => clock.t }), clock };
}

const BLOCK_REPLY = "Run this:\n```\ngit reset --soft HEAD~1\n```";
const CARD = {
  file: "Source/Inv.cpp",
  line: 142,
  text: "error C2065: 'Foo': undeclared identifier",
};

describe("ReadBackMemory", () => {
  it("reads her block for a command", () => {
    const { m } = memory();
    m.beginReply("r1");
    m.noteText(BLOCK_REPLY);
    m.endReply();
    expect(m.lineFor("command")).toBe("git reset dash dash soft HEAD tilde 1");
  });

  it("reads the first card item, then counts the rest", () => {
    const { m } = memory();
    m.beginReply("r1");
    m.noteDetail("r1", [CARD], 2);
    m.endReply();
    const line = m.lineFor("error") ?? "";
    expect(line.startsWith("Inv.cpp, line 142.")).toBe(true);
    expect(line.endsWith("There are 2 more written down.")).toBe(true);

    const one = memory();
    one.m.beginReply("r1");
    one.m.noteDetail("r1", [CARD], 1);
    one.m.endReply();
    expect(one.m.lineFor("error")).toMatch(/There is 1 more written down\.$/);
  });

  it("counts the remaining items in the list as well as the more argument", () => {
    const { m } = memory();
    m.beginReply("r1");
    m.noteDetail("r1", [CARD, { text: "b" }, { text: "c" }], 0);
    m.endReply();
    expect(m.lineFor("error")).toMatch(/There are 2 more written down\.$/);
  });

  it("counts further blocks the same way", () => {
    const { m } = memory();
    m.beginReply("r1");
    m.noteText("```\none\n```\nand\n```\ntwo\n```");
    m.endReply();
    expect(m.lineFor("command")).toBe("one There is 1 more written down.");
  });

  it("error prefers the card, command prefers the block", () => {
    const { m } = memory();
    m.beginReply("r1");
    m.noteText(BLOCK_REPLY);
    m.noteDetail("r1", [{ text: "expected 3, got 4" }], 0);
    m.endReply();
    expect(m.lineFor("error")).toBe("expected 3, got 4");
    expect(m.lineFor("command")).toBe("git reset dash dash soft HEAD tilde 1");
    expect(m.lineFor("any")).toBe("expected 3, got 4");
  });

  it("falls back to the other kind when the preferred one is missing", () => {
    const a = memory();
    a.m.beginReply("r1");
    a.m.noteText(BLOCK_REPLY);
    a.m.endReply();
    expect(a.m.lineFor("error")).toBe("git reset dash dash soft HEAD tilde 1");
    expect(a.m.lineFor("any")).toBe("git reset dash dash soft HEAD tilde 1");

    const b = memory();
    b.m.beginReply("r1");
    b.m.noteDetail("r1", [{ text: "boom" }], 0);
    b.m.endReply();
    expect(b.m.lineFor("command")).toBe("boom");
  });

  it("an item with no file is read without a location", () => {
    const { m } = memory();
    m.beginReply("r1");
    m.noteDetail("r1", [{ text: "expected 3, got 4" }], 0);
    m.endReply();
    expect(m.lineFor("error")).toBe("expected 3, got 4");
  });

  it("the file name is read exactly too, so an underscore is said as a gap", () => {
    // Speech drops "_", so "My_Inventory.cpp" would be heard as "MyInventory.cpp".
    const { m } = memory();
    m.beginReply("r1");
    m.noteDetail("r1", [{ file: "Source/My_Inventory.cpp", line: 142, text: "boom" }], 0);
    m.endReply();
    expect(m.lineFor("error")).toBe("My Inventory.cpp, line 142. boom");
  });

  it("resolved items are not read as the exact error", () => {
    // A green-again card (C1) carries the errors that have since passed: none is held now, so a
    // card of only those binds nothing and the ask goes to the model, as with no card.
    const { m } = memory();
    m.beginReply("r1");
    m.noteDetail("r1", [{ ...CARD, resolved: true }], 0);
    m.endReply();
    expect(m.lineFor("error")).toBeNull();
    expect(m.lineFor("any")).toBeNull();

    // Her block still answers, as it does under no card.
    const block = memory();
    block.m.beginReply("r1");
    block.m.noteText(BLOCK_REPLY);
    block.m.noteDetail("r1", [{ ...CARD, resolved: true }], 0);
    block.m.endReply();
    expect(block.m.lineFor("error")).toBe("git reset dash dash soft HEAD tilde 1");

    // Beside a held error, the resolved one is neither read nor counted.
    const mixed = memory();
    mixed.m.beginReply("r1");
    mixed.m.noteDetail("r1", [{ text: "passed since", resolved: true }, CARD], 0);
    mixed.m.endReply();
    expect(mixed.m.lineFor("error")).toBe(
      "Inv.cpp, line 142. error C2065: 'Foo': undeclared identifier",
    );
  });

  it("a card of only a count says the count on its own", () => {
    const { m } = memory();
    m.beginReply("r1");
    m.noteDetail("r1", [], 3);
    m.endReply();
    expect(m.lineFor("error")).toBe("There are 3 more written down.");

    const one = memory();
    one.m.beginReply("r1");
    one.m.noteDetail("r1", [], 1);
    one.m.endReply();
    expect(one.m.lineFor("any")).toBe("There is 1 more written down.");
  });

  it("the count is said in her language", () => {
    const { m } = memory();
    m.beginReply("r1");
    m.noteDetail("r1", [CARD], 2);
    m.endReply();
    const exact = "Inv.cpp, line 142. error C2065: 'Foo': undeclared identifier";
    expect(m.lineFor("error")).toBe(`${exact} There are 2 more written down.`);
    expect(m.lineFor("error", "en")).toBe(`${exact} There are 2 more written down.`);
    expect(m.lineFor("error", "ja")).toBe(`${exact} あと2件、書いてあるよ。`);
    expect(m.lineFor("error", "zh")).toBe(`${exact} 还有2条也写出来了。`);

    const one = memory();
    one.m.beginReply("r1");
    one.m.noteText("```\none\n```\nand\n```\ntwo\n```");
    one.m.endReply();
    expect(one.m.lineFor("command", "ja")).toBe("one あと1件、書いてあるよ。");
    expect(one.m.lineFor("command", "zh")).toBe("one 还有1条也写出来了。");
  });

  it("accepts a detail that arrives after the reply ended", () => {
    const { m } = memory();
    m.beginReply("r1");
    m.endReply();
    expect(m.lineFor("error")).toBeNull();
    m.noteDetail("r1", [{ text: "late" }], 0);
    expect(m.lineFor("error")).toBe("late");
  });

  it("bound to the latest reply for 120 s", () => {
    const { m, clock } = memory();
    m.beginReply("r1");
    m.noteText(BLOCK_REPLY);
    clock.t = 0;
    m.endReply();
    clock.t = 119_999;
    expect(m.lineFor("command")).not.toBeNull();
    clock.t = 120_001;
    expect(m.lineFor("command")).toBeNull();
  });

  it("a reply he had her forget is not read again, the next one is", () => {
    const { m } = memory();
    m.beginReply("r1");
    m.noteText(BLOCK_REPLY);
    m.endReply();
    expect(m.lineFor("command")).not.toBeNull();
    m.forget();
    m.noteText("```\nlate\n```");
    m.endReply();
    expect(m.lineFor("any")).toBeNull();
    m.beginReply("r2");
    m.noteText("```\ntwo\n```");
    m.endReply();
    expect(m.lineFor("command")).toBe("two");
  });

  it("a newer reply with no detail and no block gives null", () => {
    const { m } = memory();
    m.beginReply("r1");
    m.noteText(BLOCK_REPLY);
    m.endReply();
    m.beginReply("r2");
    m.noteText("Fine, thanks.");
    m.endReply();
    expect(m.lineFor("any")).toBeNull();
  });

  it("nothing bound before the reply ends", () => {
    const { m } = memory();
    m.beginReply("r1");
    m.noteText(BLOCK_REPLY);
    expect(m.lineFor("any")).toBeNull();
  });

  it("a newer reply still streaming unbinds the last one", () => {
    const { m } = memory();
    m.beginReply("r1");
    m.noteText(BLOCK_REPLY);
    m.endReply();
    m.beginReply("r2");
    expect(m.lineFor("any")).toBeNull();
    m.beginReply(null);
    expect(m.lineFor("any")).toBeNull();
  });

  it("a detail for another reply is ignored", () => {
    const { m } = memory();
    m.beginReply("r1");
    m.endReply();
    m.beginReply("r2");
    m.noteDetail("r1", [CARD], 0);
    m.endReply();
    expect(m.lineFor("error")).toBeNull();
  });
});
