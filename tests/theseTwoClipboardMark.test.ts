import { describe, expect, it } from "vitest";
import {
  ClipboardMark,
  hashClipboardText,
  klipperCurrentItem,
  looksLikePassword,
  type ClipboardSource,
} from "../src/core/theseTwo/clipboardMark.ts";

function fakeSource(items: (string | null)[]): ClipboardSource & { reads: number } {
  const source = {
    reads: 0,
    async readCurrent(): Promise<string | null> {
      const item = items[Math.min(source.reads, items.length - 1)] ?? null;
      source.reads += 1;
      return item;
    },
  };
  return source;
}

function makeMark(items: (string | null)[], windowMs?: number) {
  const source = fakeSource(items);
  let clock = 1_000_000;
  const mark = new ClipboardMark({ source, now: () => clock, windowMs });
  return {
    mark,
    source,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

function holdsString(value: unknown, needle: string, seen = new Set<unknown>()): boolean {
  if (typeof value === "string") return value.includes(needle);
  if (value === null || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  return Object.values(value).some((v) => holdsString(v, needle, seen));
}

describe("ClipboardMark", () => {
  it("an unchanged clipboard is not taken", async () => {
    const { mark } = makeMark(["same text", "same text"]);
    await mark.snapshot();
    expect(await mark.take()).toEqual({ refused: "unchanged" });
  });

  it("a clipboard copied more than 30 s after the first press is not taken", async () => {
    const { mark, source, advance } = makeMark(["before", "after copy"]);
    await mark.snapshot();
    advance(30_001);
    expect(await mark.take()).toEqual({ refused: "too-late" });
    expect(source.reads).toBe(1); // a late press never reads the clipboard
  });

  it("exactly 30 s is still in time", async () => {
    const { mark, advance } = makeMark(["before", "after copy"]);
    await mark.snapshot();
    advance(30_000);
    expect(await mark.take()).toEqual({ text: "after copy" });
  });

  it("only the current clipboard item is read", async () => {
    const calls: { program: string; args: readonly string[] }[] = [];
    const runner = async (program: string, args: readonly string[]) => {
      calls.push({ program, args });
      return JSON.stringify({ data: ["the item"] });
    };
    expect(await klipperCurrentItem(runner).readCurrent()).toBe("the item");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.program).toBe("busctl");
    expect(calls[0]?.args.filter((a) => /^(get|set|clear)/i.test(a))).toEqual([
      "getClipboardContents",
    ]);
    expect(calls[0]?.args.some((a) => /History/i.test(a))).toBe(false);
  });

  it("klipper failure or a bad shape reads as unavailable, with no other tool tried", async () => {
    const calls: string[] = [];
    const failing = async (program: string): Promise<string> => {
      calls.push(program);
      throw new Error("no klipper");
    };
    expect(await klipperCurrentItem(failing).readCurrent()).toBeNull();
    expect(calls).toEqual(["busctl"]);
    for (const raw of ["not json", JSON.stringify({ data: [] }), JSON.stringify({ data: [5] })]) {
      expect(await klipperCurrentItem(async () => raw).readCurrent()).toBeNull();
    }
  });

  it("clipboard text is gone after its turn", async () => {
    const { mark } = makeMark(["before", "fresh copied words"]);
    await mark.snapshot();
    expect(await mark.take()).toEqual({ text: "fresh copied words" });
    expect(mark.pending()).toBe(false);
    expect(holdsString(mark, "fresh copied words")).toBe(false);
    expect(holdsString(mark, hashClipboardText("before"))).toBe(false);
    expect(JSON.stringify(Object.values(mark).filter((v) => typeof v !== "object"))).not.toMatch(
      /\d{7}/,
    ); // no stored time either
    expect(await mark.take()).toEqual({ refused: "no-snapshot" });
  });

  it("a refused take also clears the snapshot", async () => {
    const { mark } = makeMark(["a", "a", "b"]);
    await mark.snapshot();
    expect(await mark.take()).toEqual({ refused: "unchanged" });
    expect(mark.pending()).toBe(false);
    expect(await mark.take()).toEqual({ refused: "no-snapshot" });
  });

  it("on Windows and macOS the desktop's clipboard is used with the same rules", async () => {
    const { mark, source, advance } = makeMark([]);
    await mark.snapshot(hashClipboardText("old"));
    expect(mark.pending()).toBe(true);
    advance(5_000);
    expect(await mark.take("new text from the desktop")).toEqual({
      text: "new text from the desktop",
    });
    expect(source.reads).toBe(0);

    await mark.snapshot(hashClipboardText("old"));
    expect(await mark.take("old")).toEqual({ refused: "unchanged" });
    await mark.snapshot(hashClipboardText("old"));
    advance(30_001);
    expect(await mark.take("new")).toEqual({ refused: "too-late" });
    expect(source.reads).toBe(0);
  });

  it("clipboard text is redacted before it is kept", async () => {
    const { mark } = makeMark(["x", "use ghp_abcdefghijklmnopqrstuvwx for it"]);
    await mark.snapshot();
    const result = await mark.take();
    expect(result).toHaveProperty("text");
    expect((result as { text: string }).text).not.toContain("ghp_abcdefghijklmnopqrstuvwx");
  });

  it("a password-like clipboard item is refused", async () => {
    const { mark } = makeMark(["x", "Tr0ub4dor&3xKcd!9Zq"]);
    await mark.snapshot();
    expect(await mark.take()).toEqual({ refused: "password-like" });
  });

  it("the snapshot keeps a hash, never the text", async () => {
    const { mark } = makeMark(["secret clipboard words", "other"]);
    await mark.snapshot();
    expect(mark.pending()).toBe(true);
    expect(holdsString(mark, "secret clipboard words")).toBe(false);
    expect(holdsString(mark, hashClipboardText("secret clipboard words"))).toBe(true);
  });

  it("take without a snapshot is refused", async () => {
    const { mark, source } = makeMark(["x"]);
    expect(await mark.take()).toEqual({ refused: "no-snapshot" });
    expect(await mark.take("given")).toEqual({ refused: "no-snapshot" });
    expect(source.reads).toBe(0);
  });

  it("a snapshot taken while the source was unavailable cannot prove a fresh copy", async () => {
    const { mark } = makeMark([null, "fresh"]);
    await mark.snapshot();
    expect(await mark.take()).toEqual({ refused: "unavailable" });
  });

  it("an unreadable clipboard at the second press is unavailable", async () => {
    const { mark } = makeMark(["x", null]);
    await mark.snapshot();
    expect(await mark.take()).toEqual({ refused: "unavailable" });
  });

  it("empty or whitespace-only text is refused", async () => {
    for (const blank of ["", "  \n\t "]) {
      const { mark } = makeMark(["x", blank]);
      await mark.snapshot();
      expect(await mark.take()).toEqual({ refused: "empty" });
    }
  });

  it("a second snapshot replaces the first and restarts the window", async () => {
    const { mark, advance } = makeMark(["a", "b", "c"]);
    await mark.snapshot();
    advance(25_000);
    await mark.snapshot();
    advance(25_000);
    expect(await mark.take()).toEqual({ text: "c" });
  });

  it("clear drops the snapshot", async () => {
    const { mark } = makeMark(["a", "b"]);
    await mark.snapshot();
    mark.clear();
    expect(mark.pending()).toBe(false);
    expect(await mark.take()).toEqual({ refused: "no-snapshot" });
  });

  it("a clear while a snapshot is still reading leaves no snapshot", async () => {
    let answer: (text: string) => void = () => undefined;
    const mark = new ClipboardMark({
      source: { readCurrent: () => new Promise<string>((resolve) => (answer = resolve)) },
      now: () => 1_000_000,
    });
    const reading = mark.snapshot();
    mark.clear(); // a screen lock lands while Klipper is being read
    answer("copied before the lock");
    await reading;
    expect(mark.pending()).toBe(false);
    expect(await mark.take("copied after")).toEqual({ refused: "no-snapshot" });
  });

  it("a snapshot started after a clear is kept", async () => {
    const { mark } = makeMark(["a", "b"]);
    mark.clear();
    await mark.snapshot();
    expect(mark.pending()).toBe(true);
  });
});

describe("looksLikePassword", () => {
  it("needs 16 characters", () => {
    expect(looksLikePassword("aB3$aB3$aB3$aB3")).toBe(false); // 15
    expect(looksLikePassword("aB3$aB3$aB3$aB3$")).toBe(true); // 16
  });
  it("needs three of the four classes", () => {
    expect(looksLikePassword("abcdefghABCDEFGH")).toBe(false); // lower, upper
    expect(looksLikePassword("abcdefgh12345678")).toBe(false); // lower, digit
    expect(looksLikePassword("abcdefghABCDEF12")).toBe(true); // lower, upper, digit
    expect(looksLikePassword("abcdefgh1234-+=_")).toBe(true); // lower, digit, symbol
  });
  it("one space makes it not a password", () => {
    expect(looksLikePassword("aB3$aB3$ aB3$aB3$")).toBe(false);
  });
  it("letters of any script are never symbols", () => {
    expect(looksLikePassword("2024年のAIモデルについて説明して")).toBe(false);
    expect(looksLikePassword("今天是2024年我们讨论人工智能模型的发展")).toBe(false);
  });
  it("a real mixed token is still password-like", () => {
    expect(looksLikePassword("Zq8#vT2!mW9$kL4@")).toBe(true);
  });
  it("prose in a script written without spaces is never a password", () => {
    expect(looksLikePassword("2024年のAIモデルについて、説明してください")).toBe(false);
    expect(looksLikePassword("今天是2024年，我们讨论AI模型的发展")).toBe(false);
    expect(looksLikePassword("2024년AI모델에대해설명해주세요。")).toBe(false);
    expect(looksLikePassword("วันนี้เราคุยเรื่อง2024และAIกัน")).toBe(false);
  });
  it("a Cyrillic and Latin mixed token is still password-like", () => {
    expect(looksLikePassword("Zq8#вТ2!mW9$kЛ4@")).toBe(true);
  });
});
