import type * as NodeFs from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  tempPathBeside,
  writeFileDurably,
  writeFileDurablySync,
  writeFlushedFile,
  writeFlushedFileSync,
} from "../src/core/durableFile.ts";
import { readFileNoFollow, readFileNoFollowSync } from "../src/core/encryptedStore.ts";
import {
  appendOwnerOnlyFile,
  moveFileWithoutOverwriting,
  writeExportFile,
  writeOwnerOnlyFile,
} from "../src/core/exportFiles.ts";

/**
 * The files she writes and reads "never through a link", with Windows stood in. A Windows PC
 * wrote the Deck Log into a link's target (readableFilesOwnerOnly.test.ts): Windows' Node has no
 * O_NOFOLLOW, so `open(path, flags | (O_NOFOLLOW ?? 0))` followed the link there.
 *
 * Stood in here: `fs.constants` is Windows' (no O_NOFOLLOW, O_NONBLOCK or O_DIRECTORY), the
 * platform is "win32", and the links are real ones, which an open without O_NOFOLLOW follows
 * here as CreateFileW follows them on Windows. What NTFS does at a link that leads nowhere is
 * stood in too: an open with O_CREAT, and a copy with COPYFILE_EXCL (CopyFileW's
 * fail-if-exists), make the file where it leads, as a Windows PC showed. A link swapped in
 * between a look and an open is made by the very open (or hard link) call (`race`). The modes
 * Windows lacks are not checked.
 */

const race = vi.hoisted(() => ({
  /** The next open of this path first makes the name a link to `to` (once). */
  path: null as string | null,
  to: "",
  fired: false,
}));

function swapInLink(path: unknown, fs: typeof NodeFs): void {
  if (race.path === null || race.fired || resolve(String(path)) !== race.path) return;
  race.fired = true;
  fs.rmSync(race.path, { force: true });
  fs.symlinkSync(race.to, race.path);
}

/** Where a create at `path` goes on NTFS: where a link there that leads nowhere leads. */
function whereNtfsMakesIt(path: unknown, fs: typeof NodeFs): string {
  const name = String(path);
  const st = fs.lstatSync(name, { throwIfNoEntry: false });
  if (!st?.isSymbolicLink() || fs.existsSync(name)) return name;
  return resolve(dirname(name), fs.readlinkSync(name));
}

/** An open's flags make the file when nothing is there (CREATE_NEW, OPEN_ALWAYS). */
function creates(flags: unknown, fs: typeof NodeFs): boolean {
  return typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0;
}

/** `fs.constants` as Windows' Node has them: no O_NOFOLLOW, O_NONBLOCK or O_DIRECTORY. */
function windowsConstants(constants: typeof NodeFs.constants): typeof NodeFs.constants {
  const missingOnWindows = new Set(["O_NOFOLLOW", "O_NONBLOCK", "O_DIRECTORY"]);
  return Object.fromEntries(
    Object.entries(constants).filter(([name]) => !missingOnWindows.has(name)),
  ) as typeof NodeFs.constants;
}

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  return {
    ...actual,
    constants: windowsConstants(actual.constants),
    openSync: (...args: Parameters<typeof actual.openSync>): number => {
      swapInLink(args[0], actual);
      const [path, ...rest] = args;
      const at = creates(rest[0], actual) ? whereNtfsMakesIt(path, actual) : path;
      return actual.openSync(at, ...(rest as [number]));
    },
    linkSync: (...args: Parameters<typeof actual.linkSync>): void => {
      swapInLink(args[1], actual);
      actual.linkSync(...args);
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  const fs = await vi.importActual<typeof NodeFs>("node:fs");
  return {
    ...actual,
    constants: windowsConstants(actual.constants),
    open: (...args: Parameters<typeof actual.open>) => {
      swapInLink(args[0], fs);
      const [path, ...rest] = args;
      const at = creates(rest[0], fs) ? whereNtfsMakesIt(path, fs) : path;
      return actual.open(at, ...(rest as [number]));
    },
    link: async (...args: Parameters<typeof actual.link>): Promise<void> => {
      swapInLink(args[1], fs);
      await actual.link(...args);
    },
    copyFile: async (...args: Parameters<typeof actual.copyFile>): Promise<void> => {
      const [from, to, mode] = args;
      const exclusive = typeof mode === "number" && (mode & fs.constants.COPYFILE_EXCL) !== 0;
      await actual.copyFile(from, exclusive ? whereNtfsMakesIt(to, fs) : to, mode);
    },
  };
});

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
let root = "";
let elsewhere = "";
let dataDir = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "astra-nolink-win-"));
  elsewhere = join(root, "elsewhere.txt");
  writeFileSync(elsewhere, "untouched\n");
  dataDir = join(root, "data");
  race.path = null;
  race.fired = false;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
});

afterEach(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  race.path = null;
  rmSync(root, { recursive: true, force: true });
});

/** Resolves to the error `run` rejected with; fails the test when it did not reject. */
async function rejection(run: () => Promise<unknown>): Promise<NodeJS.ErrnoException> {
  try {
    await run();
  } catch (error) {
    return error as NodeJS.ErrnoException;
  }
  throw new Error("expected it to be refused");
}

describe("with Windows stood in, her readable files", () => {
  it("does not stand in O_NOFOLLOW: an open here follows a link, as on Windows", async () => {
    const { constants } = await import("node:fs");
    const { constants: promisesConstants } = await import("node:fs/promises");
    expect(constants.O_NOFOLLOW).toBeUndefined();
    expect(promisesConstants.O_NOFOLLOW).toBeUndefined();
    expect(process.platform).toBe("win32");
  });

  it("are never added to through a link at the Deck Log's name", async () => {
    const log = join(root, "Documents", "Astra-Navi", "deck-log.md");
    await appendOwnerOnlyFile(log, "- a first line\n");
    rmSync(log);
    symlinkSync(elsewhere, log);

    expect((await rejection(() => appendOwnerOnlyFile(log, "- a line\n"))).code).toBe("ELOOP");
    expect(readFileSync(elsewhere, "utf8")).toBe("untouched\n");
  });

  it("are never added to through a link put at the Deck Log's name as it is opened", async () => {
    const log = join(root, "Documents", "Astra-Navi", "deck-log.md");
    await appendOwnerOnlyFile(log, "- a first line\n");
    Object.assign(race, { path: log, to: elsewhere });

    expect((await rejection(() => appendOwnerOnlyFile(log, "- a line\n"))).code).toBe("ELOOP");
    expect(race.fired).toBe(true);
    expect(readFileSync(elsewhere, "utf8")).toBe("untouched\n");
  });

  it("are never written over through a link at a research report's name", async () => {
    const report = join(root, "Documents", "Astra-Navi", "reports", "report.md");
    await writeOwnerOnlyFile(report, "# a first report\n");
    rmSync(report);
    symlinkSync(elsewhere, report);

    expect((await rejection(() => writeOwnerOnlyFile(report, "# new\n"))).code).toBe("ELOOP");
    expect(readFileSync(elsewhere, "utf8")).toBe("untouched\n");
  });

  it.each([false, true])(
    "are never written through a link at an export's name (exclusive: %s)",
    async (exclusive) => {
      const target = join(root, "exports", "what-she-has-done.md");
      await writeExportFile(target, "# first\n", { dataDir });
      rmSync(target);
      symlinkSync(elsewhere, target);

      const error = await rejection(() =>
        writeExportFile(target, "# new\n", { dataDir, exclusive }),
      );
      expect(error.code).toBe(exclusive ? "EEXIST" : "ELOOP");
      expect(readFileSync(elsewhere, "utf8")).toBe("untouched\n");
    },
  );

  it.each(["an existing file", "a missing file"])(
    "are never copied through a link to %s at the name they are moved to",
    async (kind) => {
      // copyFile with COPYFILE_EXCL: CopyFileW's fail-if-exists on Windows, O_EXCL elsewhere.
      const source = join(root, "data", "self-check.md");
      mkdirSync(dirname(source), { recursive: true });
      writeFileSync(source, "# self-check\n");
      const wanted = join(root, "exports", "self-check.md");
      mkdirSync(dirname(wanted), { recursive: true });
      const target = kind === "a missing file" ? join(root, "nowhere.md") : elsewhere;
      symlinkSync(target, wanted, "file");

      const placed = await moveFileWithoutOverwriting(source, wanted);

      expect(placed).not.toBe(wanted);
      expect(readFileSync(placed, "utf8")).toBe("# self-check\n");
      expect(lstatSync(wanted).isSymbolicLink()).toBe(true);
      if (kind === "a missing file") expect(existsSync(target)).toBe(false);
      else expect(readFileSync(target, "utf8")).toBe("untouched\n");
    },
  );

  it("still write a plain file in their place, as before", async () => {
    const log = join(root, "Documents", "Astra-Navi", "deck-log.md");
    await appendOwnerOnlyFile(log, "- one\n");
    await appendOwnerOnlyFile(log, "- two\n");
    expect(readFileSync(log, "utf8")).toBe("- one\n- two\n");
    const report = join(root, "Documents", "Astra-Navi", "reports", "report.md");
    await writeOwnerOnlyFile(report, "# a long first report\n");
    await writeOwnerOnlyFile(report, "# short\n");
    expect(readFileSync(report, "utf8")).toBe("# short\n");
  });
});

describe("with Windows stood in, a sealed file of hers", () => {
  it("is never read through a link put at its name between the look and the open", async () => {
    const file = join(root, "key-slots.json");
    writeFileSync(file, '{"mine":true}');
    Object.assign(race, { path: file, to: elsewhere });
    const error = await rejection(() => readFileNoFollow(file));
    expect(race.fired).toBe(true);
    expect(error.code).toBe("ELOOP");
    expect(error.message).toMatch(/^Refused /);
  });

  it("is never read through a link put at its name between the look and the open (sync)", () => {
    const file = join(root, "key-slots.json");
    writeFileSync(file, '{"mine":true}');
    Object.assign(race, { path: file, to: elsewhere });
    let thrown: NodeJS.ErrnoException | null = null;
    try {
      readFileNoFollowSync(file);
    } catch (error) {
      thrown = error as NodeJS.ErrnoException;
    }
    expect(race.fired).toBe(true);
    expect(thrown?.code).toBe("ELOOP");
    expect(thrown?.message).toMatch(/^Refused /);
  });

  it("is never written through a link at the temporary name beside it", async () => {
    const target = join(root, "sealed.json");
    const tmp = tempPathBeside(target);
    symlinkSync(elsewhere, tmp);
    expect((await rejection(() => writeFlushedFile(tmp, Buffer.from("new")))).code).toBe("EEXIST");
    // What was at the name is not hers: it is left there.
    expect(lstatSync(tmp).isSymbolicLink()).toBe(true);
    expect(() => writeFlushedFileSync(tmp, Buffer.from("new"))).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    );
    expect(lstatSync(tmp).isSymbolicLink()).toBe(true);
    expect(readFileSync(elsewhere, "utf8")).toBe("untouched\n");
  });

  it("is never written through a link put at the temporary name as it is made", async () => {
    const target = join(root, "sealed.json");
    const tmp = tempPathBeside(target);
    Object.assign(race, { path: tmp, to: elsewhere });
    expect((await rejection(() => writeFlushedFile(tmp, Buffer.from("new")))).code).toBe("EEXIST");
    expect(race.fired).toBe(true);
    expect(readFileSync(elsewhere, "utf8")).toBe("untouched\n");
  });

  it.each(["async", "sync"])(
    "replaces a link at its own name with the file, never writing where it led (%s)",
    async (way) => {
      const target = join(root, "sealed.json");
      symlinkSync(elsewhere, target);
      if (way === "sync") writeFileDurablySync(target, Buffer.from("new"));
      else await writeFileDurably(target, Buffer.from("new"));
      expect(lstatSync(target).isFile()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("new");
      expect(readFileSync(elsewhere, "utf8")).toBe("untouched\n");
      // No temporary file is left beside it.
      expect(readdirSync(root).sort()).toEqual(["elsewhere.txt", "sealed.json"]);
    },
  );
});

describe("every open in src that must not follow a link", () => {
  it("goes through openNoFollow, the only place that says O_NOFOLLOW", () => {
    const srcDir = join(import.meta.dirname, "..", "src");
    const sayingIt: string[] = [];
    for (const entry of readdirSync(srcDir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:ts|tsx|mts)$/.test(entry.name)) continue;
      const file = join(entry.parentPath, entry.name);
      if (readFileSync(file, "utf8").includes("O_NOFOLLOW")) {
        sayingIt.push(relative(srcDir, file).split("\\").join("/"));
      }
    }
    expect(sayingIt).toEqual(["core/noFollowOpen.ts"]);
    expect(existsSync(join(srcDir, "core", "noFollowOpen.ts"))).toBe(true);
  });

  it("copies to a new file with copyFileNoFollow, never COPYFILE_EXCL", () => {
    // COPYFILE_EXCL is CopyFileW's fail-if-exists on Windows, which writes the copy where a
    // link at the name leads when that is nowhere.
    const srcDir = join(import.meta.dirname, "..", "src");
    const sayingIt: string[] = [];
    for (const entry of readdirSync(srcDir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:ts|tsx|mts)$/.test(entry.name)) continue;
      const file = join(entry.parentPath, entry.name);
      if (readFileSync(file, "utf8").includes("COPYFILE_EXCL")) {
        sayingIt.push(relative(srcDir, file).split("\\").join("/"));
      }
    }
    expect(sayingIt).toEqual(["core/noFollowOpen.ts"]);
  });
});
