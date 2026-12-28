import type * as fs from "node:fs";
import {
  appendFileSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import type * as fsPromises from "node:fs/promises";
import {
  appendFile,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  rmdir,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SnapshotUndoManager, type UndoResult } from "../src/core/snapshotUndo.ts";
import type { SnapshotUndoManagerOptions } from "../src/core/snapshotUndo/types.ts";
import { undoWords } from "../src/shared/undoWords.ts";
import { power, powerOn } from "./helpers/powerCut.ts";
import { undoTold } from "./helpers/undoTold.ts";
import { windowsDisk, windowsDiskOff } from "./helpers/windowsDisk.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const { windowsPromises } = await import("./helpers/windowsDisk.ts");
  const { withPowerCut } = await import("./helpers/powerCut.ts");
  return withPowerCut(windowsPromises(await importOriginal<typeof fsPromises>()));
});
vi.mock("node:fs", async (importOriginal) => {
  const { windowsSync } = await import("./helpers/windowsDisk.ts");
  const { withPowerCut } = await import("./helpers/powerCut.ts");
  return withPowerCut(windowsSync(await importOriginal<typeof fs>()));
});

let root = "";
let home = "";
let options: Partial<SnapshotUndoManagerOptions> = {};
let undo: SnapshotUndoManager;

const at = (name: string): string => join(home, ...name.split("/"));

/** The app is started anew. */
function restart(more: Partial<SnapshotUndoManagerOptions> = {}): void {
  options = { ...options, ...more };
  undo = new SnapshotUndoManager({
    unsealedForTestsOnly: true,
    snapshotRoot: join(root, "copies"),
    home: root,
    enableNativeSnapshots: false,
    ...options,
  });
}

/** Every name in his folder with what is in it. */
function everything(folder = home): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    const name = relative(home, path).split(sep).join("/");
    if (!entry.isDirectory()) found[name] = readFileSync(path, "utf8");
    else Object.assign(found, { [`${name}/`]: "" }, everything(path));
  }
  return found;
}

/** Notes what `paths` hold, lets her change happen and notes how it left them. */
async function hers(
  paths: readonly string[],
  change: () => Promise<unknown>,
  sources: readonly string[] = [],
): Promise<string> {
  const { snapshotId } = await undo.capturePreChange({
    tool: "run_command",
    paths: paths.map(at),
    sources: sources.map(at),
    workspace: home,
    reason: "test",
  });
  await change();
  await undo.recordPostChange(snapshotId);
  return snapshotId;
}

const put = async (name: string, text: string): Promise<void> => {
  await mkdir(dirname(at(name)), { recursive: true });
  await writeFile(at(name), text);
};
const exact = (result: UndoResult): void => {
  expect(result.ok, undoTold(result)).toBe(true);
  expect(result.skippedPaths, undoTold(result)).toEqual([]);
};
const names = (result: UndoResult): string[] =>
  result.skippedPaths.map(({ path }) => relative(home, path).split(sep).join("/")).sort();

const DISKS = [
  ["this disk", {}],
  ["a disk as Windows has it", { platform: "win32" }],
] as const;

describe.each(DISKS)("an undo on %s", (_name, disk) => {
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "undo-lost-")));
    home = join(root, "his");
    await mkdir(home);
    options = disk;
    restart();
    windowsDisk.on = "platform" in disk;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    powerOn();
    windowsDiskOff();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  describe("takes away only what nothing is lost with", () => {
    it("moves an album of any size back, of which no copy could be kept", async () => {
      restart({ maxFilesPerDir: 2, maxTotalBytesPerDir: 10 });
      for (let n = 0; n < 9; n += 1)
        await put(`Holiday/${n}.jpg`, `picture ${n}, larger than all copies`);
      await put("Pictures/old.jpg", "old");
      const before = everything();
      const id = await hers(["Holiday", "Pictures"], () =>
        rename(at("Holiday"), at("Pictures/Holiday")),
      );
      const result = await undo.undo(id);
      exact(result);
      expect(undoWords([result])).toBe("Undone. 9 files are as before.");
      expect(everything()).toEqual(before);
      // And there again, as every undo can be.
      exact(await undo.undo(result.preUndoSnapshotId ?? ""));
      expect(everything()["Pictures/Holiday/8.jpg"]).toContain("picture 8");
    });

    it("moves single files back out of a folder that has others in it", async () => {
      restart({ maxFilesPerDir: 1, maxTotalBytesPerDir: 4 });
      for (const n of ["a", "b", "c"]) await put(`in/${n}.txt`, `text of ${n}`);
      await put("out/other.txt", "another text");
      const before = everything();
      const id = await hers(["in", "out"], async () => {
        for (const n of ["a", "b"]) await rename(at(`in/${n}.txt`), at(`out/${n}.txt`));
      });
      exact(await undo.undo(id));
      expect(everything()).toEqual(before);
    });

    it("leaves a moved file where it is when its old place is taken, and says so by name", async () => {
      await put("Downloads/setup.zip", "the setup");
      const id = await hers(["Downloads/setup.zip", "setup.zip"], () =>
        rename(at("Downloads/setup.zip"), at("setup.zip")),
      );
      await put("Downloads/setup.zip", "another one of his");
      const now = everything();
      const result = await undo.undo(id);
      expect(everything()).toEqual(now);
      expect(result.skippedPaths).toMatchObject([
        { path: at("Downloads/setup.zip"), why: "changed" },
        { path: at("setup.zip"), why: "kept", because: "taken" },
      ]);
      expect(undoWords([result])).toContain(
        '"setup.zip" is still there, because something else is at its old place now.',
      );
      // Once the place is free it can still be done.
      await rm(at("Downloads/setup.zip"));
      const again = await undo.undo(id);
      expect(everything()["Downloads/setup.zip"], undoTold(again)).toBe("the setup");
      expect(everything()["setup.zip"]).toBeUndefined();
    });

    it("leaves the only old text when the file it was a backup of was changed again", async () => {
      await put("report.txt", "ORIGINAL");
      const id = await hers(["report.txt", "report.txt.bak"], async () => {
        await rename(at("report.txt"), at("report.txt.bak"));
        await writeFile(at("report.txt"), "HERS");
      });
      await appendFile(at("report.txt"), " and HIS");
      const now = everything();
      const result = await undo.undo(id);
      expect(everything()).toEqual(now);
      expect(names(result)).toEqual(["report.txt", "report.txt.bak"]);
      expect(undoWords([result])).toContain('"report.txt.bak" is still there');
    });

    it("takes a backup away once the file it was made of is back", async () => {
      await put("report.txt", "ORIGINAL");
      const before = everything();
      const id = await hers(["report.txt", "report.txt.bak"], async () => {
        await copyFile(at("report.txt"), at("report.txt.bak"));
        await writeFile(at("report.txt"), "HERS");
      });
      exact(await undo.undo(id));
      expect(everything()).toEqual(before);
    });

    it.each([
      ["was changed", () => appendFile(at("photos/1.jpg"), "!"), "stays"],
      ["is gone", () => rm(at("photos/1.jpg")), "stays"],
      ["was only moved", () => rename(at("photos"), at("2024")), "goes"],
      ["stands", () => Promise.resolve(), "goes"],
    ])(
      "asks of a copy whether the file it was made of still stands: it %s",
      async (_how, his, ends) => {
        await put("photos/1.jpg", "one");
        const id = await hers(["copy"], () => cp(at("photos"), at("copy"), { recursive: true }), [
          "photos",
        ]);
        await his();
        const now = everything();
        const result = await undo.undo(id);
        if (ends === "stays") {
          expect(everything()).toEqual(now);
          expect(result.skippedPaths).toMatchObject([
            { path: at("copy/1.jpg"), why: "kept", because: "source" },
          ]);
          return;
        }
        exact(result);
        delete now["copy/"];
        delete now["copy/1.jpg"];
        expect(everything()).toEqual(now);
      },
    );

    it("follows a file to where a later change of hers brought it", async () => {
      await put("photos/1.jpg", "one");
      const copied = await hers(["copy.jpg"], () => copyFile(at("photos/1.jpg"), at("copy.jpg")), [
        "photos/1.jpg",
      ]);
      const outside = join(root, "elsewhere.jpg");
      const { snapshotId } = await undo.capturePreChange({
        tool: "run_command",
        paths: [at("photos/1.jpg"), outside],
        reason: "test",
      });
      await rename(at("photos/1.jpg"), outside);
      await undo.recordPostChange(snapshotId);
      exact(await undo.undo(copied));
      expect(everything()).toEqual({ "photos/": "" });
      exact(await undo.undo(snapshotId));
      expect(everything()["photos/1.jpg"]).toBe("one");
    });

    it("knows of each copy which file it is one of, among many of one size", async () => {
      const many = Array.from({ length: 30 }, (_, n) => String(n).padStart(2, "0"));
      for (const n of many) await put(`in/${n}/note.txt`, `the text ${n}`);
      const id = await hers(
        ["out"],
        async () => {
          for (const n of many) {
            await mkdir(at(`out/${n}`), { recursive: true });
            // Some under the name they had, and some under another.
            const name = Number(n) % 2 === 0 ? "note.txt" : `${n}.txt`;
            await copyFile(at(`in/${n}/note.txt`), at(`out/${n}/${name}`));
          }
        },
        ["in"],
      );
      await rm(at("in/04/note.txt"));
      await writeFile(at("in/07/note.txt"), "his new one");
      const result = await undo.undo(id);
      // Only what is left of the two that are gone stays.
      const left = Object.values(everything(at("out"))).filter(Boolean);
      expect(left).toEqual(["the text 04", "the text 07"]);
      expect(names(result), undoTold(result)).toEqual(["out/04/note.txt", "out/07/07.txt"]);
      expect(result.skippedPaths.map(({ because }) => because)).toEqual(["source", "source"]);
    });

    it("puts a file back and keeps beside it what may be the only one of another", async () => {
      await put("a.txt", "text of a");
      await put("b.txt", "text of b");
      const id = await hers(["b.txt"], () => copyFile(at("a.txt"), at("b.txt")), ["a.txt"]);
      await rm(at("a.txt"));
      const result = await undo.undo(id);
      expect(everything(), undoTold(result)).toEqual({ "b.txt": "text of b", "b (2).txt": "text of a" });
      expect(undoWords([result])).toBe(
        'Only partly undone: 1 put back. What was in "b.txt" is in "b (2).txt" now, because the file it was copied from is gone or was changed.',
      );
    });

    it.each([
      ["just before", 0],
      ["a while before", 120],
    ])("sees that one was copied over another written with it %s", async (_when, wait) => {
      await put("a.txt", "text of a");
      await put("b.txt", "text of b");
      const together = new Date(Date.now() - 5_000);
      for (const name of ["b.txt", "a.txt"]) await utimes(at(name), together, together);
      await new Promise((resolve) => setTimeout(resolve, wait));
      const before = everything();
      const id = await hers(["b.txt"], () => copyFile(at("a.txt"), at("b.txt")), ["a.txt"]);
      exact(await undo.undo(id));
      expect(everything()).toEqual(before);
    });

    it("lets go of what is hers alone, wherever she copied it", async () => {
      await put("a.txt", "his");
      const before = everything();
      const id = await hers(
        ["a.txt", "new.txt", "new2.txt"],
        async () => {
          await writeFile(at("a.txt"), "HERS");
          await copyFile(at("a.txt"), at("new.txt"));
          await copyFile(at("new.txt"), at("new2.txt"));
        },
        ["a.txt", "new.txt"],
      );
      exact(await undo.undo(id));
      expect(everything()).toEqual(before);
    });

    it("turns round files that changed places with one another", async () => {
      for (const n of ["a", "b", "c"]) await put(`${n}.txt`, `text of ${n}`);
      const before = everything();
      const id = await hers(["a.txt", "b.txt", "c.txt", "tmp"], async () => {
        await rename(at("a.txt"), at("tmp"));
        await rename(at("b.txt"), at("a.txt"));
        await rename(at("c.txt"), at("b.txt"));
        await rename(at("tmp"), at("c.txt"));
      });
      exact(await undo.undo(id));
      expect(everything()).toEqual(before);
    });

    it("undoes two moves in any order", async () => {
      await put("Downloads/setup.zip", "the setup");
      await put("docs/2025/jan.txt", "january");
      await mkdir(at("empty"));
      const before = everything();
      const first = await hers(["Downloads/setup.zip", "setup.zip"], () =>
        rename(at("Downloads/setup.zip"), at("setup.zip")),
      );
      const second = await hers(["docs/2025", "empty"], () =>
        rename(at("docs/2025"), at("empty/2025")),
      );
      exact(await undo.undo(first));
      exact(await undo.undo(second));
      expect(everything()).toEqual(before);
    });
  });

  describe("looks at each file again right before it is touched", () => {
    /** What he does the moment the undo begins to change things. */
    const meanwhile = (id: string, his: () => void): Promise<UndoResult> => {
      let done = false;
      return undo.undo(id, {
        onProgress: () => {
          if (!done) his();
          done = true;
        },
      });
    };

    it("and leaves alone what he wrote into a file that was about to be replaced", async () => {
      await put("a.txt", "ORIGINAL");
      const id = await hers(["a.txt"], () => writeFile(at("a.txt"), "HERS"));
      const result = await meanwhile(id, () => appendFileSync(at("a.txt"), " and HIS"));
      expect(everything()).toEqual({ "a.txt": "HERS and HIS" });
      expect(result.skippedPaths).toMatchObject([{ path: at("a.txt"), why: "changed" }]);
      expect(result.ok).toBe(false);
    });

    it("and leaves alone what he wrote into a file that was about to go", async () => {
      const id = await hers(["new.txt"], () => writeFile(at("new.txt"), "HERS"));
      const result = await meanwhile(id, () => appendFileSync(at("new.txt"), " and HIS"));
      expect(everything()).toEqual({ "new.txt": "HERS and HIS" });
      expect(names(result)).toEqual(["new.txt"]);
    });

    it("and does not write over a file he put at a free place", async () => {
      await put("a.txt", "ORIGINAL");
      const id = await hers(["a.txt"], () => rm(at("a.txt")));
      const result = await meanwhile(id, () => writeFileSync(at("a.txt"), "HIS"));
      expect(everything()).toEqual({ "a.txt": "HIS" });
      expect(names(result)).toEqual(["a.txt"]);
    });

    it("and says so of what he wrote into a file on its way back in a folder", async () => {
      for (const n of ["1", "2", "3"]) await put(`album/${n}.txt`, `text ${n}`);
      const id = await hers(["album", "moved"], () => rename(at("album"), at("moved")));
      const result = await meanwhile(id, () => appendFileSync(at("moved/2.txt"), " and HIS"));
      expect(everything()).toEqual({
        "album/": "",
        "album/1.txt": "text 1",
        "album/2.txt": "text 2 and HIS",
        "album/3.txt": "text 3",
      });
      expect(result.skippedPaths).toMatchObject([{ path: at("album/2.txt"), why: "changed" }]);
      expect(result.ok).toBe(false);
      expect(result.restoredPaths).toHaveLength(2);
    });

    it("and gives what he wrote into a file with a new date no old one", async () => {
      await put("a.txt", "ORIGINAL");
      const old = new Date("2020-02-02T02:02:02Z");
      utimesSync(at("a.txt"), old, old);
      const id = await hers(["a.txt"], async () => utimesSync(at("a.txt"), new Date(), new Date()));
      const result = await meanwhile(id, () => appendFileSync(at("a.txt"), " and HIS"));
      expect(everything()).toEqual({ "a.txt": "ORIGINAL and HIS" });
      expect(statSync(at("a.txt")).mtimeMs).toBeGreaterThan(old.getTime() + 1_000_000);
      expect(result.skippedPaths).toMatchObject([{ path: at("a.txt"), why: "changed" }]);
    });

    it("and keeps a new folder that he saved something in", async () => {
      const id = await hers(["fresh"], () => put("fresh/hers.txt", "HERS"));
      const result = await meanwhile(id, () => writeFileSync(at("fresh/his.txt"), "HIS"));
      expect(everything()["fresh/his.txt"]).toBe("HIS");
      expect(undoWords([result])).toContain(
        '"fresh" is still there, because something else is in it now.',
      );
    });

    it("also where the new text has the length and the date of the old one", async () => {
      await put("a.txt", "ORIGINAL");
      const id = await hers(["a.txt"], () => writeFile(at("a.txt"), "HERS"));
      const result = await meanwhile(id, () => {
        const { atime, mtime } = statSync(at("a.txt"));
        writeFileSync(at("a.txt"), "MINE");
        utimesSync(at("a.txt"), atime, mtime);
      });
      expect(everything(), undoTold(result)).toEqual({ "a.txt": "MINE" });
    });
  });

  describe("leaves folders alone that are not its own", () => {
    it("does not bring back an empty folder that he took away", async () => {
      await mkdir(at("docs/2025"), { recursive: true });
      await put("film.txt", "film");
      const id = await hers(
        ["docs/2025"],
        () => copyFile(at("film.txt"), at("docs/2025/film.txt")),
        ["film.txt"],
      );
      await rm(at("docs/2025"), { recursive: true });
      const now = everything();
      const result = await undo.undo(id);
      expect(everything(), undoTold(result)).toEqual(now);
    });

    it("and never stands in the way of the undo of a later change", async () => {
      await mkdir(at("docs/2025"), { recursive: true });
      await put("film.txt", "film");
      const copied = await hers(
        ["docs/2025"],
        () => copyFile(at("film.txt"), at("docs/2025/film.txt")),
        ["film.txt"],
      );
      const removed = await hers(["docs/2025"], () => rm(at("docs/2025"), { recursive: true }));
      await undo.undo(copied);
      exact(await undo.undo(removed));
      expect(everything()).toEqual({
        "docs/": "",
        "docs/2025/": "",
        "docs/2025/film.txt": "film",
        "film.txt": "film",
      });
    });

    it("brings back an empty folder that she took away", async () => {
      await mkdir(at("docs/empty"), { recursive: true });
      const before = everything();
      const id = await hers(["docs"], () => rmdir(at("docs/empty")));
      exact(await undo.undo(id));
      expect(everything()).toEqual(before);
    });

    it("does not count his own new files as a fault of hers", async () => {
      await put("docs/a.txt", "ORIGINAL");
      const id = await hers(["docs"], () => writeFile(at("docs/a.txt"), "HERS"));
      await put("docs/mine.txt", "MINE");
      const result = await undo.undo(id);
      exact(result);
      expect(result.hisSince).toEqual([at("docs/mine.txt")]);
      expect(undoWords([result])).toBe("Undone. One file is as before.");
    });
  });

  describe("that was cut off", () => {
    /** Files that come back, a new folder that goes, and a folder that moves back. */
    const three = async (): Promise<string> => {
      for (let n = 0; n < 12; n += 1) await put(`texts/${n}.txt`, `text ${n}`);
      await put("album/1.jpg", "one");
      return hers(["texts", "fresh", "album", "moved"], async () => {
        for (let n = 0; n < 12; n += 2) await writeFile(at(`texts/${n}.txt`), "HERS");
        for (let n = 1; n < 12; n += 2) await rm(at(`texts/${n}.txt`));
        for (let n = 0; n < 12; n += 1) await put(`fresh/deep/${n}.txt`, `new ${n}`);
        await rename(at("album"), at("moved"));
      });
    };
    const START = Object.fromEntries([
      ["album/", ""],
      ["album/1.jpg", "one"],
      ["texts/", ""],
      ...Array.from({ length: 12 }, (_, n) => [`texts/${n}.txt`, `text ${n}`]),
    ]) as Record<string, string>;

    it("stops when the app closes, says so, and is finished by the next press", async () => {
      const id = await three();
      expect(undo.undoing(id)).toBeNull();
      let closed: Promise<void> | undefined;
      const first = await undo.undo(id, {
        onProgress: () => {
          expect(undo.undoing(id)?.total).toBeGreaterThan(20);
          closed ??= undo.stopUndoing();
        },
      });
      await closed;
      expect(first).toMatchObject({ ok: false, stopped: "cutOff" });
      expect(undoWords([first])).toMatch(
        /^The undo was cut off after \d+ of \d+\. Press Undo again to finish it\.$/,
      );
      expect((await undo.getSnapshot(id))?.undoing).toBeDefined();
      // Nothing begins any more in an app that closes.
      expect(await undo.undo(id)).toMatchObject({ ok: false, restoredPaths: [], removedPaths: [] });

      restart();
      const second = await undo.undo(id);
      exact(second);
      expect(everything()).toEqual(START);
      const record = await undo.getSnapshot(id);
      expect(record?.undoing).toBeUndefined();
      expect(record?.undoneAt).toBeDefined();
      // The whole of it can be undone in its turn, not only what the second press did.
      exact(await undo.undo(second.preUndoSnapshotId ?? ""));
      expect(everything()["texts/0.txt"]).toBe("HERS");
      expect(everything()["fresh/deep/11.txt"]).toBe("new 11");
      expect(everything()["moved/1.jpg"]).toBe("one");
    });

    it("is finished by the next press wherever the PC went off", { timeout: 120_000 }, async () => {
      let cuts = 0;
      for (let after = 0; ; after += 1) {
        await rm(home, { recursive: true, force: true });
        await put("a.txt", "a");
        await put("b.txt", "b");
        await put("ring/1.txt", "one");
        await put("ring/2.txt", "two");
        await put("album/1.jpg", "photo");
        const before = everything();
        const id = await hers(["a.txt", "b.txt", "ring", "album", "moved", "fresh"], async () => {
          await writeFile(at("a.txt"), "HERS");
          await rm(at("b.txt"));
          await mkdir(at("b.txt"));
          await put("b.txt/in.txt", "HERS");
          await rename(at("ring/1.txt"), at("ring/tmp"));
          await rename(at("ring/2.txt"), at("ring/1.txt"));
          await rename(at("ring/tmp"), at("ring/2.txt"));
          await rename(at("album"), at("moved"));
          await put("fresh/new.txt", "HERS");
        });
        powerOn(after);
        await undo.undo(id).catch(() => undefined);
        const cut = power.off;
        powerOn();
        restart();
        const record = await undo.getSnapshot(id);
        if (record?.undoneAt === undefined) {
          const result = await undo.undo(id);
          expect(everything(), `off after ${after}: ${undoTold(result)}`).toEqual(before);
          if (record?.undoing) {
            cuts += 1;
            exact(result);
          }
        } else expect(everything(), `off after ${after}`).toEqual(before);
        if (!cut) break;
      }
      expect(cuts).toBeGreaterThan(10);
    });

    it("takes the empty file with it that a new one begins as on Windows, and no other", async () => {
      const id = await three();
      let closed: Promise<void> | undefined;
      await undo.undo(id, { onProgress: () => (closed ??= undo.stopUndoing()) });
      await closed;
      const inHand = (await undo.getSnapshot(id))?.undoing?.made ?? [];
      expect(inHand.length).toBeGreaterThan(0);
      restart();
      const beside = relative(home, dirname(inHand[0] ?? "")).split(sep).join("/");
      const inThere = (name: string): string => (beside ? `${beside}/${name}` : name);
      const leftOver = inThere(`.astra-new-${"0a".repeat(12)}`);
      const written = inThere(`.astra-new-${"0b".repeat(12)}`);
      const other = inThere(".astra-new-one");
      await put(leftOver, "");
      await put(written, "text");
      await put(other, "");
      await undo.undo(id);
      const now = Object.keys(everything());
      expect(now).not.toContain(leftOver);
      expect(now).toEqual(expect.arrayContaining([written, other]));
    });

    it("leaves alone what he did before the next press", async () => {
      const id = await three();
      let closed: Promise<void> | undefined;
      await undo.undo(id, { onProgress: () => (closed ??= undo.stopUndoing()) });
      await closed;
      restart();
      rmSync(at("texts/3.txt"), { force: true });
      await put("texts/0.txt", "MINE");
      await put("fresh/deep/mine.txt", "MINE");
      const result = await undo.undo(id);
      const now = everything();
      expect(now["texts/0.txt"], undoTold(result)).toBe("MINE");
      expect(now["fresh/deep/mine.txt"]).toBe("MINE");
      expect(now["album/1.jpg"]).toBe("one");
      expect(Object.keys(now).filter((name) => name.includes(".astra-undo"))).toEqual([]);
      expect(result.ok).toBe(false);
    });
  });
});
