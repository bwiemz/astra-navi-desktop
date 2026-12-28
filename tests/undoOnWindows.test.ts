import type * as fs from "node:fs";
import type * as fsPromises from "node:fs/promises";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setMarks } from "../src/core/snapshotUndo/helpers.ts";
import { SnapshotUndoManager, type UndoResult } from "../src/core/snapshotUndo.ts";
import { undoTold } from "./helpers/undoTold.ts";
import { windowsDisk, windowsDiskOff } from "./helpers/windowsDisk.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const { windowsPromises } = await import("./helpers/windowsDisk.ts");
  return windowsPromises(await importOriginal<typeof fsPromises>());
});
vi.mock("node:fs", async (importOriginal) => {
  const { windowsSync } = await import("./helpers/windowsDisk.ts");
  return windowsSync(await importOriginal<typeof fs>());
});

let root = "";
let workspace = "";
let undo: SnapshotUndoManager;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "undo-windows-"));
  workspace = join(root, "workspace");
  await mkdir(workspace);
  undo = new SnapshotUndoManager({
    unsealedForTestsOnly: true,
    snapshotRoot: join(root, "copies"),
    home: root,
    platform: "win32",
  });
  windowsDisk.on = true;
});

afterEach(async () => {
  windowsDiskOff();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const at = (...names: string[]): string => join(workspace, ...names);

/** Copies what `paths` hold, lets `change` happen and notes how it left them. */
async function changes(paths: readonly string[], change: () => Promise<void>): Promise<string> {
  const { snapshotId } = await undo.capturePreChange({
    tool: "run_command",
    paths,
    workspace,
    reason: "test",
  });
  await change();
  await undo.recordPostChange(snapshotId);
  return snapshotId;
}

const whole = (result: UndoResult): void => {
  expect(result.ok, undoTold(result)).toBe(true);
  expect(result.skippedPaths, undoTold(result)).toEqual([]);
};

describe("an undo on a disk that behaves as Windows' does", () => {
  it("brings a removed folder back, with the empty folder in it", async () => {
    await mkdir(at("clean", "empty"), { recursive: true });
    await writeFile(at("clean", "readme.txt"), "ok");
    const id = await changes([at("clean")], () => rm(at("clean"), { recursive: true }));
    whole(await undo.undo(id));
    expect((await lstat(at("clean", "empty"))).isDirectory()).toBe(true);
    expect(await readFile(at("clean", "readme.txt"), "utf8")).toBe("ok");
  });

  it("puts a file in place of a folder and a folder in place of a file, there and back again", async () => {
    await writeFile(at("essay"), "ORIGINAL");
    const id = await changes([at("essay")], async () => {
      await rm(at("essay"));
      await mkdir(at("essay", "deep"), { recursive: true });
      await writeFile(at("essay", "deep", "a.txt"), "NEW");
    });
    const first = await undo.undo(id);
    whole(first);
    expect(await readFile(at("essay"), "utf8")).toBe("ORIGINAL");
    const second = await undo.undo(first.preUndoSnapshotId ?? "");
    whole(second);
    expect(await readFile(at("essay", "deep", "a.txt"), "utf8")).toBe("NEW");
    whole(await undo.undo(second.preUndoSnapshotId ?? ""));
    expect(await readFile(at("essay"), "utf8")).toBe("ORIGINAL");
  });

  it("gives a folder and a file back whether they may be written, and a date", async () => {
    await mkdir(at("album"));
    await writeFile(at("album", "a.txt"), "a");
    await chmod(at("album", "a.txt"), 0o444);
    await utimes(at("album", "a.txt"), 1_000_000, 1_000_000);
    const id = await changes([at("album")], () => rm(at("album"), { recursive: true }));
    whole(await undo.undo(id));
    const info = await lstat(at("album", "a.txt"));
    expect(info.mode & 0o777).toBe(0o444);
    expect(info.mtimeMs).toBe(1_000_000_000);
  });

  it("names the place and the reason where something can't be put back", async () => {
    await mkdir(at("held"));
    await writeFile(at("held", "a.txt"), "before");
    const id = await changes([at("held", "a.txt")], () => writeFile(at("held", "a.txt"), "after"));
    windowsDisk.held.set(at("held", "a.txt"), Infinity);
    const result = await undo.undo(id);
    expect(result.ok).toBe(false);
    expect(result.error).toContain(at("held", "a.txt"));
    expect(result.error).toContain("EBUSY");
    expect(await readFile(at("held", "a.txt"), "utf8")).toBe("after");
  });
});

describe("a folder's marks", () => {
  it("are set by its name on Windows, and only what the disk there can keep", async () => {
    await mkdir(at("folder"));
    windowsDisk.refused.length = 0;
    expect(await setMarks(at("folder"), { mode: 0o755 }, false, "win32")).toBe(true);
    expect(await setMarks(at("folder"), { mode: 0o666, mtimeMs: 5000 }, false, "win32")).toBe(true);
    expect((await lstat(at("folder"))).mtimeMs).toBe(5000);
    await setMarks(at("folder"), { mode: 0o444 }, false, "win32");
    expect((await lstat(at("folder"))).mode & 0o777).toBe(0o444);
    expect(windowsDisk.refused).toEqual([]);
  });

  it("are set through a handle elsewhere, which Windows would refuse", async () => {
    await mkdir(at("folder"));
    await expect(setMarks(at("folder"), { mode: 0o444 }, false, "linux")).rejects.toThrow(/EPERM/);
    windowsDisk.on = false;
    const marks = setMarks(at("folder"), { mode: 0o700 }, false, "linux");
    // The real one refuses it as the stand-in does.
    if (process.platform === "win32") return expect(marks).rejects.toThrow(/EPERM/);
    expect(await marks).toBe(true);
    expect((await lstat(at("folder"))).mode & 0o777).toBe(0o700);
  });
});
