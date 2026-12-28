import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SnapshotUndoManager,
  type SnapshotUndoManagerOptions,
  type UndoResult,
} from "../src/core/snapshotUndo.ts";
import { defaultExec, fingerprint, sha256File } from "../src/core/snapshotUndo/helpers.ts";
import { textInTurns } from "../src/core/snapshotUndo/turns.ts";
import { undoWords } from "../src/shared/undoWords.ts";

/**
 * What an undo comes to when there is much to copy: a new copy never costs an older change its
 * undo, a very large file is not read whole, and what is no part of a copy is kept.
 */

let root = "";
let workspace = "";
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "astra-undo-limits-")));
  workspace = join(root, "home", "workspace");
  await mkdir(workspace, { recursive: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const at = (name: string): string => join(workspace, name);
const manager = (more: Partial<SnapshotUndoManagerOptions> = {}): SnapshotUndoManager =>
  new SnapshotUndoManager({
    unsealedForTestsOnly: true,
    snapshotRoot: join(root, "copies"),
    home: join(root, "home"),
    enableNativeSnapshots: false,
    ...more,
  });

/** One change of `names`, with the copy from before it, and the record of how it left them. */
async function changed(
  undo: SnapshotUndoManager,
  names: readonly string[],
  change: () => Promise<unknown>,
): Promise<string> {
  const paths = names.map(at);
  const { snapshotId } = await undo.capturePreChange({
    tool: "run_command",
    paths,
    reason: "test",
    workspace,
  });
  await change();
  await undo.recordPostChange(snapshotId);
  return snapshotId;
}

describe("room for the copies", () => {
  const LIMIT = 40_000;
  const large = "x".repeat(30_000);

  it("keeps what an older change can be undone by, however much an undo copies first", async () => {
    const undo = manager({ maxTotalSnapshotBytes: LIMIT, maxSnapshotCount: 2 });
    await writeFile(at("a.txt"), "his own\n");
    const older = await changed(undo, ["a.txt"], () => writeFile(at("a.txt"), "hers\n"));
    const newer = await changed(undo, ["b.txt"], () => writeFile(at("b.txt"), large.repeat(2)));

    expect(await undo.undo(newer)).toMatchObject({ ok: true, removedPaths: [at("b.txt")] });
    expect(await undo.undo(older)).toMatchObject({ ok: true, restoredPaths: [at("a.txt")] });
    expect(await readFile(at("a.txt"), "utf8")).toBe("his own\n");
  });

  it("lets go first of what nothing can be undone by any more", async () => {
    const undo = manager({ maxTotalSnapshotBytes: LIMIT, maxSnapshotCount: 3 });
    await writeFile(at("a.txt"), "his own\n");
    const older = await changed(undo, ["a.txt"], () => writeFile(at("a.txt"), "hers\n"));
    const done = await changed(undo, ["b.txt"], () => writeFile(at("b.txt"), "hers\n"));
    const { preUndoSnapshotId } = await undo.undo(done);
    expect(preUndoSnapshotId).toBeTruthy();
    const newer = await changed(undo, ["c.txt"], () => writeFile(at("c.txt"), "hers\n"));
    const newest = await changed(undo, ["d.txt"], () => writeFile(at("d.txt"), "hers\n"));
    const kept = (await undo.listSnapshots()).map((record) => record.snapshotId);
    expect(kept.sort()).toEqual([older, newer, newest].sort());
  });

  it("keeps a small older copy beside a very large new one, and still ends at its limit", async () => {
    const undo = manager({ maxTotalSnapshotBytes: LIMIT });
    await writeFile(at("a.txt"), "his own\n");
    await writeFile(at("film"), large.repeat(3));
    const small = await changed(undo, ["a.txt"], () => writeFile(at("a.txt"), "hers\n"));
    const films: string[] = [];
    for (const text of ["one", "two", "three"]) {
      films.push(await changed(undo, ["film"], () => writeFile(at("film"), text + large.repeat(3))));
    }
    const kept = (await undo.listSnapshots()).map((record) => record.snapshotId);
    expect(kept.sort()).toEqual([small, films.at(-1)].sort());
  });
});

describe("a very large file", () => {
  const TWO_GB = 2 * 1024 ** 3;
  /** Of that length, and with nothing in it that takes room on the disk. */
  const film = async (name: string): Promise<string> => {
    await writeFile(at(name), "film");
    await truncate(at(name), TWO_GB + 1);
    return at(name);
  };

  it("is hashed part by part, whatever its length", async () => {
    for (const length of [0, 1, 1024 * 1024 - 1, 1024 * 1024, 1024 * 1024 + 1, 3_500_000]) {
      const bytes = Buffer.alloc(length, "astra");
      await writeFile(at("part"), bytes);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      expect(await sha256File(at("part")), String(length)).toBe(sha256);
      expect(await fingerprint(at("part")), String(length)).toBe(sha256);
    }
  });

  it("is told by what the disk notes of it, which any change of it changes", async () => {
    const path = await film("film.mkv");
    const before = await fingerprint(path);
    expect(before).toMatch(/^disk /);
    expect(await fingerprint(path)).toBe(before);
    const date = new Date("2026-12-01T10:00:00.000Z");
    await utimes(path, date, date);
    const dated = await fingerprint(path);
    expect(dated).not.toBe(before);
    await appendFile(path, "his");
    await utimes(path, date, date);
    expect(await fingerprint(path)).not.toBe(dated);
  });

  it("is taken away again when she made it, and never once he has changed it", async () => {
    const undo = manager();
    // The copy an undo makes first takes this much room, and is not what is looked at here.
    const inside = undo as unknown as {
      storeCopy: () => Promise<{ sha256: string }>;
      roomForCopies: () => Promise<number>;
    };
    vi.spyOn(inside, "storeCopy").mockResolvedValue({ sha256: "0".repeat(64) });
    vi.spyOn(inside, "roomForCopies").mockResolvedValue(Infinity);
    const his = await changed(undo, ["one.mkv"], () => film("one.mkv"));
    await appendFile(at("one.mkv"), "his");
    const result: UndoResult = await undo.undo(his);
    expect(result).toMatchObject({ ok: false, removedPaths: [] });
    expect(undoWords([result])).toBe(
      "Nothing was undone: the files were changed again since then.",
    );

    await mkdir(at("films"));
    const hers = await changed(undo, ["two.mkv", "films"], async () => {
      await film("two.mkv");
      await film(join("films", "three.mkv"));
    });
    expect(await undo.undo(hers)).toMatchObject({ ok: true });
    expect(await readdir(workspace)).toEqual(["films", "one.mkv"]);
    expect(await readdir(at("films"))).toEqual([]);
  });
});

describe.runIf(process.platform === "linux")("the tags of a file", () => {
  const TAG = "user.astra-test";
  const python = (code: string, ...args: string[]): string =>
    execFileSync("python3", ["-I", "-c", `import os, sys\n${code}`, ...args], { encoding: "utf8" });

  it("stay with a file that was written into, and are no reason to copy from another", async () => {
    const asked: string[][] = [];
    const undo = manager({
      exec: (program, args) => {
        asked.push([program, ...args]);
        return Promise.resolve({ stdout: "", stderr: "" });
      },
    });
    for (const name of ["same.txt", "other.txt"]) await writeFile(at(name), "his\n");
    const id = await changed(undo, ["same.txt", "other.txt"], async () => {
      await writeFile(at("same.txt"), "hers\n");
      await writeFile(at("new.txt"), "hers\n");
      await rename(at("new.txt"), at("other.txt"));
    });
    asked.length = 0;
    expect(await undo.undo(id)).toMatchObject({ ok: true });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.slice(0, 3)).toEqual(["cp", "--attributes-only", "--preserve=xattr"]);
    expect(asked[0]).toContain(at("same.txt"));
    // Where it can't be done the text comes back all the same.
    expect(await readFile(at("same.txt"), "utf8")).toBe("his\n");
  });

  it("are there again after an undo", async (ctx) => {
    await writeFile(at("a.txt"), "his\n");
    try {
      python("os.setxattr(sys.argv[1], sys.argv[2], b'red')", at("a.txt"), TAG);
      await copyFile(at("a.txt"), at("b.txt"));
      await defaultExec("cp", ["--attributes-only", "--preserve=xattr", at("a.txt"), at("b.txt")]);
    } catch {
      ctx.skip("no python3, no GNU cp, or a disk that keeps no tags");
    }
    const undo = manager();
    const id = await changed(undo, ["a.txt"], () => writeFile(at("a.txt"), "hers\n"));
    expect(await undo.undo(id)).toMatchObject({ ok: true });
    expect(await readFile(at("a.txt"), "utf8")).toBe("his\n");
    expect(python("print(os.getxattr(sys.argv[1], sys.argv[2]).decode())", at("a.txt"), TAG)).toBe(
      "red\n",
    );
  });
});

describe("the record of a very large folder", () => {
  it("is written as JSON.stringify writes it, with room for others in between", async () => {
    const files = Array.from({ length: 40_000 }, (_, n) => ({
      relPath: `a/"${n}"\n`,
      mode: n % 7 === 0 ? null : 0o644,
      owner: n % 5 === 0 ? undefined : [n, 0],
    }));
    const record = {
      snapshotId: "snap",
      left: undefined,
      none: [],
      empty: {},
      targets: [
        {
          path: "a",
          dirManifest: files,
          dirAfterMarks: Object.fromEntries(files.map((file) => [file.relPath, file])),
        },
        { path: "b", dirManifest: files.slice(0, 1_001).map(({ relPath }) => relPath) },
        null,
        "text",
      ],
      some: [undefined, 1, [null, [undefined]]],
      ["__proto__"]: { "10": 1, b: 2, "2": 3 },
    };
    let turns = 0;
    let over = false;
    const others = (): void => {
      turns += 1;
      if (!over) setImmediate(others);
    };
    setImmediate(others);
    const text = await textInTurns(record);
    over = true;
    expect(text === JSON.stringify(record)).toBe(true);
    expect(turns).toBeGreaterThan(1);
    expect(await textInTurns(undefined)).toBeUndefined();
    expect(await textInTurns([])).toBe("[]");
  });
});
