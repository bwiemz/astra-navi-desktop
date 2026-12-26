import { describe, expect, it } from "vitest";
import { undoingWords, undoWords, type UndoOutcome } from "../src/shared/undoWords.ts";

const outcome = (more: Partial<UndoOutcome>): UndoOutcome => ({
  ok: false,
  restoredPaths: [],
  removedPaths: [],
  skippedPaths: [],
  folders: ["/home/me/work", "/home/me"],
  ...more,
});
const kept = (
  path: string,
  because: "taken" | "source" | "noCopy" | "changed",
  wasAt?: string,
) => ({
  path,
  why: "kept" as const,
  because,
  ...(wasAt === undefined ? {} : { wasAt }),
});

describe("what an undo says", () => {
  it("counts what stays where it is, names three of it, where, and why", () => {
    const photos = [1, 2, 3, 4, 5, 6, 7].map((n) =>
      kept(`/home/me/Pictures/Holiday/${n}.jpg`, "taken"),
    );
    expect(undoWords([outcome({ skippedPaths: photos })])).toBe(
      'Nothing was undone. 7 files are still in "Pictures/Holiday" ("1.jpg", "2.jpg", "3.jpg" and 4 more), because something else is at their old places now.',
    );
    expect(
      undoWords([outcome({ skippedPaths: photos.slice(0, 2), restoredPaths: ["/home/me/a"] })]),
    ).toBe(
      'Only partly undone: 1 put back. "1.jpg" and "2.jpg" are still in "Pictures/Holiday", because something else is at their old places now.',
    );
  });

  it("tells one thing of its place and its reason, in his folder or out of it", () => {
    expect(undoWords([outcome({ skippedPaths: [kept("/home/me/work/a.bak", "changed")] })])).toBe(
      'Nothing was undone. "a.bak" is still there, because what was there before was changed again since then.',
    );
    // Not every name that begins alike is in the folder.
    expect(
      undoWords([outcome({ skippedPaths: [kept("/home/me2/deep/er/a.txt", "source")] })]),
    ).toBe(
      'Nothing was undone. "a.txt" is still in "deep/er", because the file it was copied from is gone or was changed.',
    );
    const windows = outcome({
      folders: ["C:\\Users\\Me"],
      skippedPaths: [kept("C:\\Users\\Me\\Pictures\\a.jpg", "noCopy")],
    });
    expect(undoWords([windows])).toBe(
      'Nothing was undone. "a.jpg" is still in "Pictures", because it may be all that is left of something that could not be put back.',
    );
  });

  it("tells two with one name apart", () => {
    const skippedPaths = [
      { path: "/home/me/Downloads/setup.zip", why: "changed" as const },
      { path: "/home/me/b.txt", why: "changed" as const },
      kept("/home/me/work/setup.zip", "taken"),
    ];
    expect(undoWords([outcome({ skippedPaths })])).toBe(
      'Nothing was undone. Not as before: "Downloads/setup.zip" (changed again since then), "b.txt" (changed again since then). "setup.zip" is still there, because something else is at its old place now.',
    );
  });

  it("says two reasons at most, and counts the rest", () => {
    const skippedPaths = [
      kept("/home/me/work/a", "taken"),
      kept("/home/me/work/b", "source"),
      kept("/home/me/work/c", "source"),
      kept("/home/me/work/d", "noCopy"),
    ];
    expect(undoWords([outcome({ skippedPaths })])).toBe(
      'Nothing was undone. "b" and "c" are still there, because the files they were copied from are gone or were changed. "a" is still there, because something else is at its old place now. 1 more is still there as well.',
    );
  });

  it("says under which name a thing is now that could not stay at its place", () => {
    const beside = (n: number) =>
      kept(`/home/me/work/${n} (2).txt`, "changed", `/home/me/work/${n}.txt`);
    const restoredPaths = ["/home/me/work/1.txt"];
    expect(undoWords([outcome({ restoredPaths, skippedPaths: [beside(1)] })])).toBe(
      'Only partly undone: 1 put back. What was in "1.txt" is in "1 (2).txt" now, because what was there before was changed again since then.',
    );
    const many = undoWords([outcome({ restoredPaths, skippedPaths: [1, 2, 3, 4, 5].map(beside) })]);
    expect(many).toContain('What was in "3.txt" is in "3 (2).txt" now');
    expect(many).not.toContain('"4.txt"');
    expect(many).toMatch(/ So are 2 more\.$/);
  });

  it("asks for another press where it was cut off, whatever else was done", () => {
    const cut = outcome({ stopped: "cutOff", progress: { done: 1200, total: 50_000 } });
    const whole = outcome({ ok: true, restoredPaths: ["/home/me/a"] });
    expect(undoWords([whole, cut])).toBe(
      "The undo was cut off after 1,200 of 50,000. Press Undo again to finish it.",
    );
    expect(undoWords([outcome({ stopped: "cutOff" })])).toBe(
      "The undo was cut off. Press Undo again to finish it.",
    );
  });

  it("says how far it is, once that is known", () => {
    expect(undoingWords({ done: 1200, total: 50_000 })).toBe("Putting back 1,200 of 50,000");
    expect(undoingWords({ done: 0, total: 0 })).toBe("Looking at what can be put back");
  });
});
