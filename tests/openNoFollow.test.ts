import type * as NodeFs from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openNoFollow, openNoFollowSync } from "../src/core/noFollowOpen.ts";
import { isMadeBeside } from "./helpers/madeBeside.ts";

/**
 * Opening a file of hers without following a link at its own name, on every platform
 * (`openNoFollow` in src/core/noFollowOpen.ts). A Windows PC wrote the Deck Log into a link's
 * target (readableFilesOwnerOnly.test.ts): Node has no O_NOFOLLOW there, so every open that
 * added `O_NOFOLLOW ?? 0` followed a link.
 *
 * Each case runs as on Linux (the system's O_NOFOLLOW) and with Windows stood in (the
 * `platform` argument is "win32": the name is looked at, opened without O_NOFOLLOW, and the
 * open file checked to be the one at the name). The links are real ones, which an open without
 * O_NOFOLLOW follows here as CreateFileW follows them on Windows. A link swapped in between the
 * look and the open is made by the very `open` (or, for a new file, `link`) call the helper
 * makes (`race` below). With Windows stood in, an open with O_CREAT at a link that leads
 * nowhere makes the file where it leads, as CREATE_NEW and OPEN_ALWAYS do on NTFS. What only
 * Windows has (a junction to a drive) is not exercised here; on a Windows PC the same cases run
 * against them for real.
 */

const race = vi.hoisted(() => ({
  /** The next open of this path first makes the name a link to `to` (once). */
  path: null as string | null,
  to: "",
  fired: false,
  /**
   * Right after each open of this path, a new plain file is renamed over the name (as another
   * of her programs replacing it would), `replacements` times.
   */
  replacedPath: null as string | null,
  replacements: 0,
  /** Replacements the system refused (Windows does not let a name change while it is open). */
  refusedBySystem: 0,
  /**
   * An open with O_CREAT at a link that leads nowhere makes the file where the link leads, as
   * NTFS does with CREATE_NEW and OPEN_ALWAYS, instead of refusing it as POSIX's O_EXCL does.
   */
  createsThroughDanglingLink: false,
  /** The flags of every open of this path itself. */
  watchedPath: null as string | null,
  opensOfWatched: [] as number[],
  /** Every path opened, in order. */
  opened: [] as string[],
  /** When set, every hard link fails with this code (a drive that makes none, or worse). */
  linkFails: null as string | null,
  /** When set, the name a hard link has just made here is removed again (once). */
  removedAfterLink: null as string | null,
}));

/** Where an exclusive create would go if it followed a dangling link at `path`, or null. */
function danglingTarget(path: unknown, flags: unknown, fs: typeof NodeFs): string | null {
  if (!race.createsThroughDanglingLink || typeof flags !== "number") return null;
  if ((flags & fs.constants.O_CREAT) === 0) return null;
  const name = String(path);
  const st = fs.lstatSync(name, { throwIfNoEntry: false });
  if (!st?.isSymbolicLink() || fs.existsSync(name)) return null;
  return resolve(dirname(name), fs.readlinkSync(name));
}

function swapInLink(path: unknown, fs: typeof NodeFs): void {
  if (race.path === null || race.fired || resolve(String(path)) !== race.path) return;
  race.fired = true;
  fs.rmSync(race.path, { force: true });
  fs.symlinkSync(race.to, race.path);
}

function replaceAfterOpen(path: unknown, fs: typeof NodeFs): void {
  const name = race.replacedPath;
  if (name === null || race.replacements <= 0 || resolve(String(path)) !== name) return;
  race.replacements -= 1;
  fs.writeFileSync(`${name}.fresh`, "theirs\n");
  try {
    fs.renameSync(`${name}.fresh`, name);
    return;
  } catch {
    // Windows refuses to rename a file over one that is open (EPERM). A writer may still remove
    // the name and make a new file at it, where the system lets an open file's name go.
    fs.rmSync(`${name}.fresh`, { force: true });
  }
  try {
    fs.unlinkSync(name);
    fs.writeFileSync(name, "theirs\n", { flag: "wx" });
  } catch {
    race.refusedBySystem += 1;
  }
}

function watchOpen(path: unknown, flags: unknown): void {
  race.opened.push(resolve(String(path)));
  if (race.watchedPath !== null && resolve(String(path)) === race.watchedPath) {
    race.opensOfWatched.push(typeof flags === "number" ? flags : -1);
  }
}

function removeAfterLink(to: unknown, fs: typeof NodeFs): void {
  if (race.removedAfterLink === null || resolve(String(to)) !== race.removedAfterLink) return;
  race.removedAfterLink = null;
  fs.rmSync(String(to), { force: true });
}

function failLinkIfAsked(): void {
  if (race.linkFails === null) return;
  throw Object.assign(new Error(`${race.linkFails}: hard link refused`), {
    code: race.linkFails,
    syscall: "link",
  });
}

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>): number => {
      watchOpen(args[0], args[1]);
      swapInLink(args[0], actual);
      const through = danglingTarget(args[0], args[1], actual);
      if (through !== null) return actual.openSync(through, ...(args.slice(1) as [number]));
      const fd = actual.openSync(...args);
      replaceAfterOpen(args[0], actual);
      return fd;
    },
    linkSync: (...args: Parameters<typeof actual.linkSync>): void => {
      swapInLink(args[1], actual);
      failLinkIfAsked();
      actual.linkSync(...args);
      removeAfterLink(args[1], actual);
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  const fs = await vi.importActual<typeof NodeFs>("node:fs");
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      watchOpen(args[0], args[1]);
      swapInLink(args[0], fs);
      const through = danglingTarget(args[0], args[1], fs);
      if (through !== null) return actual.open(through, ...(args.slice(1) as [number]));
      const handle = await actual.open(...args);
      replaceAfterOpen(args[0], fs);
      return handle;
    },
    link: async (...args: Parameters<typeof actual.link>): Promise<void> => {
      swapInLink(args[1], fs);
      failLinkIfAsked();
      await actual.link(...args);
      removeAfterLink(args[1], fs);
    },
  };
});

const { O_RDONLY, O_WRONLY, O_CREAT, O_TRUNC, O_APPEND, O_EXCL } = fsConstants;

interface Shape {
  name: string;
  flags: number;
  /** Creates the file when nothing is at the name. */
  creates: boolean;
  /** O_CREAT|O_EXCL: what is at the name, a link included, is refused as existing. */
  exclusive: boolean;
}

/** Every kind of open the program makes without following a link. */
const SHAPES: readonly Shape[] = [
  { name: "a read", flags: O_RDONLY, creates: false, exclusive: false },
  { name: "a write in place", flags: O_WRONLY | O_CREAT, creates: true, exclusive: false },
  { name: "a replace", flags: O_WRONLY | O_CREAT | O_TRUNC, creates: true, exclusive: false },
  { name: "an append", flags: O_WRONLY | O_CREAT | O_APPEND, creates: true, exclusive: false },
  { name: "a new file", flags: O_WRONLY | O_CREAT | O_EXCL, creates: true, exclusive: true },
];

type LinkKind = "file" | "missing" | "folder" | "junction";
const LINK_KINDS: readonly LinkKind[] = ["file", "missing", "folder", "junction"];

let root = "";
const RACE_AT_REST = {
  path: null,
  fired: false,
  replacedPath: null,
  replacements: 0,
  refusedBySystem: 0,
  createsThroughDanglingLink: false,
  watchedPath: null,
  linkFails: null,
  removedAfterLink: null,
} as const;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "astra-nofollow-"));
  Object.assign(race, RACE_AT_REST, { opensOfWatched: [], opened: [] });
});
afterEach(() => {
  Object.assign(race, RACE_AT_REST, { opensOfWatched: [], opened: [] });
  rmSync(root, { recursive: true, force: true });
});

/** What a link of `kind` leads to, made (or, for `missing`, not made) in the test folder. */
function linkTarget(kind: LinkKind): string {
  if (kind === "missing") return join(root, "nowhere.txt");
  if (kind === "file") {
    const file = join(root, "elsewhere.txt");
    writeFileSync(file, "untouched\n");
    return file;
  }
  const folder = join(root, kind === "folder" ? "a-folder" : "a-junction-target");
  mkdirSync(folder);
  writeFileSync(join(folder, "inside.txt"), "untouched\n");
  return folder;
}

/** A link at `name` to `target`, of the kind Windows makes for it. */
function plantLink(kind: LinkKind, target: string, name: string): void {
  symlinkSync(target, name, kind === "folder" ? "dir" : kind === "junction" ? "junction" : "file");
}

/** Throws unless what the link led to is as it was made. */
function expectUntouched(kind: LinkKind, target: string): void {
  if (kind === "missing") {
    expect(existsSync(target)).toBe(false);
    return;
  }
  if (kind === "file") {
    expect(readFileSync(target, "utf8")).toBe("untouched\n");
    return;
  }
  expect(readdirSync(target)).toEqual(["inside.txt"]);
  expect(readFileSync(join(target, "inside.txt"), "utf8")).toBe("untouched\n");
}

/** Opens, writes `text` when the open writes, reads it all when it reads, closes. */
async function useAsync(
  path: string,
  shape: Shape,
  platform: NodeJS.Platform,
  text = "new\n",
): Promise<string | null> {
  const handle = await openNoFollow(path, shape.flags, 0o600, platform);
  try {
    if (shape.flags === O_RDONLY) return await handle.readFile("utf8");
    await handle.write(text);
    return null;
  } finally {
    await handle.close();
  }
}

function useSync(
  path: string,
  shape: Shape,
  platform: NodeJS.Platform,
  text = "new\n",
): string | null {
  const fd = openNoFollowSync(path, shape.flags, 0o600, platform);
  try {
    if (shape.flags === O_RDONLY) {
      const buffer = Buffer.alloc(1024);
      return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8");
    }
    writeSync(fd, text);
    return null;
  } finally {
    closeSync(fd);
  }
}

/** The error `run` threw, or fails the test when it threw none. */
async function caught(run: () => unknown): Promise<NodeJS.ErrnoException> {
  try {
    await run();
  } catch (error) {
    return error as NodeJS.ErrnoException;
  }
  throw new Error("expected the open to be refused");
}

const MODES = process.platform !== "win32";
const PLATFORMS: readonly NodeJS.Platform[] = ["linux", "win32"];
const WAYS = [
  { way: "async", use: useAsync },
  { way: "sync", use: useSync },
] as const;

describe.each(PLATFORMS)("opening without following a link, as on %s", (platform) => {
  describe.each(WAYS)("($way)", ({ use }) => {
    describe.each(SHAPES)("$name", (shape) => {
      it.each(LINK_KINDS)(
        "is refused with a link to a %s at the name, and what the link leads to is untouched",
        async (kind) => {
          const target = linkTarget(kind);
          const name = join(root, "her-file.txt");
          plantLink(kind, target, name);

          const error = await caught(() => use(name, shape, platform));

          // As O_NOFOLLOW refuses it; O_CREAT|O_EXCL refuses any name that is taken, a link too.
          expect(error.code).toBe(shape.exclusive ? "EEXIST" : "ELOOP");
          expectUntouched(kind, target);
          expect(lstatSync(name).isSymbolicLink()).toBe(true);
        },
      );

      it("works on a plain file at the name", async () => {
        const name = join(root, "her-file.txt");
        writeFileSync(name, "old line\n");
        if (shape.exclusive) {
          expect((await caught(() => use(name, shape, platform))).code).toBe("EEXIST");
          expect(readFileSync(name, "utf8")).toBe("old line\n");
          return;
        }
        const read = await use(name, shape, platform);
        const expected: Record<string, string> = {
          "a read": "old line\n",
          "a write in place": "new\nline\n",
          "a replace": "new\n",
          "an append": "old line\nnew\n",
        };
        expect(readFileSync(name, "utf8")).toBe(expected[shape.name]);
        if (shape.flags === O_RDONLY) expect(read).toBe("old line\n");
      });

      it("makes the file when nothing is at the name, or says there is none", async () => {
        const name = join(root, "her-file.txt");
        if (!shape.creates) {
          expect((await caught(() => use(name, shape, platform))).code).toBe("ENOENT");
          expect(existsSync(name)).toBe(false);
          return;
        }
        await use(name, shape, platform);
        expect(lstatSync(name).isFile()).toBe(true);
        expect(readFileSync(name, "utf8")).toBe("new\n");
        if (MODES) expect(statSync(name).mode & 0o777).toBe(0o600);
      });

      it("is refused when a link to another file is put at the name between the look and the open", async () => {
        const target = linkTarget("file");
        const name = join(root, "her-file.txt");
        // A new file is made only at a free name: a taken one is refused at the look, before
        // any open, so the race is at a name that was free when it was looked at.
        if (!shape.exclusive) writeFileSync(name, "mine\n");
        Object.assign(race, { path: name, to: target });

        const error = await caught(() => use(name, shape, platform));

        expect(race.fired).toBe(true);
        expect(error.code).toBe(shape.exclusive ? "EEXIST" : "ELOOP");
        // Not read, not cut short, not added to, not written over.
        expectUntouched("file", target);
      });

      it.skipIf(shape.exclusive)(
        "is not refused when another plain file is renamed over the name as it is opened",
        async () => {
          // What a writer replacing the file does (`writeFileDurably`): no link is involved.
          const name = join(root, "her-file.txt");
          writeFileSync(name, "mine\n");
          Object.assign(race, { replacedPath: name, replacements: 1 });

          const read = await use(name, shape, platform);

          expect(race.replacements).toBe(0);
          if (shape.flags === O_RDONLY) expect(["mine\n", "theirs\n"]).toContain(read);
          expect(lstatSync(name).isFile()).toBe(true);
        },
      );

      it.skipIf(!shape.creates)(
        "is refused when a link to a missing file is put at a free name between the look and the open",
        async () => {
          const target = linkTarget("missing");
          const name = join(root, "her-file.txt");
          // As NTFS does: an open with O_CREAT there would make the file where the link leads.
          race.createsThroughDanglingLink = platform === "win32";
          Object.assign(race, { path: name, to: target });

          const error = await caught(() => use(name, shape, platform));

          expect(race.fired).toBe(true);
          expect(error.code).toBe(shape.exclusive ? "EEXIST" : "ELOOP");
          // Nothing was made where the link leads.
          expectUntouched("missing", target);
        },
      );
    });
  });
});

describe("with Windows stood in", () => {
  it.each(WAYS)(
    "makes nothing where a dangling link at a new file's name leads, even if the system would follow it ($way)",
    async ({ use }) => {
      const exclusiveShape: Shape = {
        name: "a new file",
        flags: O_WRONLY | O_CREAT | O_EXCL,
        creates: true,
        exclusive: true,
      };
      const target = join(root, "where-it-leads.txt");
      const name = join(root, "her-new-file.txt");
      symlinkSync(target, name);
      race.createsThroughDanglingLink = true;

      const error = await caught(() => use(name, exclusiveShape, "win32"));

      // Taken, as POSIX says of any name a link holds, and nothing made where it leads.
      expect(error.code).toBe("EEXIST");
      expect(existsSync(target)).toBe(false);
    },
  );

  it("opens the file a plain name leads to, through a linked folder above it", async () => {
    // O_NOFOLLOW is about the file's own name only: a folder on the way may be a link.
    const real = join(root, "real-folder");
    mkdirSync(real);
    writeFileSync(join(real, "note.txt"), "hello\n");
    symlinkSync(real, join(root, "linked-folder"), "dir");
    const readShape: Shape = { name: "a read", flags: O_RDONLY, creates: false, exclusive: false };
    const read = await useAsync(join(root, "linked-folder", "note.txt"), readShape, "win32");
    expect(read).toBe("hello\n");
  });

  it.each(WAYS)(
    "refuses a name that keeps changing to other files as it is opened, after a few looks ($way)",
    async ({ use }) => {
      const readShape: Shape = {
        name: "a read",
        flags: O_RDONLY,
        creates: false,
        exclusive: false,
      };
      const name = join(root, "her-file.txt");
      writeFileSync(name, "mine\n");
      Object.assign(race, { replacedPath: name, replacements: 100 });

      let error: NodeJS.ErrnoException | null = null;
      try {
        await use(name, readShape, "win32");
      } catch (thrown) {
        error = thrown as NodeJS.ErrnoException;
      }
      if (error === null && race.refusedBySystem > 0) {
        // This system lets no other file take the name of a file that is open: the name cannot
        // change under the open, which is then the file at the name.
        return;
      }

      // Fail closed: the open file is never one the name was not, however often it is tried.
      expect(error?.code).toBe("ELOOP");
      expect(100 - race.replacements).toBeGreaterThan(1);
      expect(100 - race.replacements).toBeLessThan(10);
    },
  );

  describe.each(WAYS)("($way) a new file", ({ use }) => {
    it("is refused when its new name is removed before it is looked at, and says so", async () => {
      // A test once removed its folder while a save was being made in it: the file made at the
      // name was gone when the name was looked at. Still a refusal (ELOOP), never a "none there"
      // (ENOENT); only the words differ from a link.
      const exclusive = SHAPES.find((shape) => shape.exclusive);
      if (exclusive === undefined) throw new Error("no exclusive shape");
      const name = join(root, "her-file.txt");
      race.removedAfterLink = resolve(name);

      const error = await caught(() => use(name, exclusive, "win32"));

      expect(error.code).toBe("ELOOP");
      expect(error.message).toMatch(/name was removed while it was being opened/);
      expect(error.message).not.toMatch(/went through a link/);
    });
  });

  describe.each(WAYS)("($way)", ({ use }) => {
    describe.each(SHAPES.filter((shape) => shape.creates))("$name", (shape) => {
      it("never opens the new file's own name to make it, and leaves no other name", async () => {
        // An open with O_CREAT at a name follows a link put there that leads nowhere on NTFS:
        // the file is made at a name of its own and given this one by a hard link.
        const name = join(root, "her-file.txt");
        race.watchedPath = name;

        await use(name, shape, "win32");

        expect(race.opensOfWatched.filter((flags) => (flags & O_CREAT) !== 0)).toEqual([]);
        expect(readFileSync(name, "utf8")).toBe("new\n");
        expect(readdirSync(root)).toEqual(["her-file.txt"]);
        // Made at a name the tests that follow a file by its name know (madeBeside.ts).
        expect(race.opened.filter((path) => isMadeBeside(path))).toHaveLength(1);
      });

      it("makes it with an open at its name on a drive that makes no hard links", async () => {
        // FAT and exFAT make no hard links, and hold no links of any kind either.
        const codes = ["ENOTSUP", "EOPNOTSUPP", "EISDIR", "ENOSYS"];
        for (const code of codes) {
          const name = join(root, `her-file-${code}.txt`);
          race.linkFails = code;
          await use(name, shape, "win32");
          expect(lstatSync(name).isFile(), code).toBe(true);
          expect(readFileSync(name, "utf8"), code).toBe("new\n");
        }
        expect(readdirSync(root).sort()).toEqual(
          codes.map((code) => `her-file-${code}.txt`).sort(),
        );
      });

      it("says the folder is missing of the file it was asked for, not of a name of its own", async () => {
        const name = join(root, "no-such-folder", "her-file.txt");

        const error = await caught(() => use(name, shape, "win32"));

        expect(error.code).toBe("ENOENT");
        expect(error.path).toBe(name);
        expect(error.message).toContain(name);
        expect(error.message).not.toContain(".astra-new-");
      });

      it("is refused, and leaves nothing, when a hard link fails for any other reason", async () => {
        // EPERM among them: a refusal of access, which says nothing of hard links, so no reason
        // to open at the name instead.
        for (const code of ["EPERM", "EACCES", "EIO"]) {
          const name = join(root, "her-file.txt");
          race.linkFails = code;

          const error = await caught(() => use(name, shape, "win32"));

          expect(error.code, code).toBe(code);
          expect(readdirSync(root), code).toEqual([]);
        }
      });
    });
  });
});
