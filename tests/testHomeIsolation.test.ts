/**
 * A test never reads or writes the user's real home folder. A Windows run wrote her workspace
 * into the real `%USERPROFILE%\Documents\Astra-Navi`: the tests changed `HOME`, and on
 * Windows `os.homedir()` reads `USERPROFILE`. So every test file is given a home folder of
 * its own in every variable that names one (tests/helpers/testHome.ts), and a guard fails
 * any test that looks in the real one all the same, in Node children too
 * (tests/helpers/realHomeGuard.ts).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import hostPaths, { join, resolve, sep, win32 } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  forbiddenPath,
  guardRules,
  isNetworkName,
  isTestRunnerThread,
  realHomeRules,
  refusalMessage,
  REAL_HOME_ALLOWED_ENV,
  REAL_HOME_ROOTS_ENV,
} from "./helpers/realHomeGuard.ts";
import {
  drainRealHomeTouches,
  homeVariables,
  lookableFolders,
  testHome,
} from "./helpers/testHome.ts";

const realRoots = (): string[] => JSON.parse(process.env[REAL_HOME_ROOTS_ENV] ?? "[]") as string[];
const allowedFolders = (): string[] =>
  JSON.parse(process.env[REAL_HOME_ALLOWED_ENV] ?? "[]") as string[];
/** A name as the system compares it: Windows and macOS ignore case. */
const fold = (path: string): string =>
  process.platform === "win32" || process.platform === "darwin" ? path.toLowerCase() : path;
const inside = (path: string, folder: string): boolean =>
  fold(path) === fold(folder) || fold(path).startsWith(`${fold(folder)}${sep}`);
/** What a test would make of a real data folder, under each real root. */
const DATA_FOLDERS = [
  "astra-navi",
  "ai-chan",
  join("Documents", "Astra-Navi"),
  join("Documents", "AI-chan"),
  join(".local", "share", "astra-navi"),
  join(".local", "share", "ai-chan"),
];
/** A name in the real home that is never there: the guard refuses it before it is looked at. */
const probe = (): string =>
  join(realRoots()[0] ?? "/nonexistent", `astra-guard-probe-${process.pid}`);

afterEach(() => {
  // What these tests caused on purpose is taken away before the setup checks.
  drainRealHomeTouches();
});

describe("a test's home folder", () => {
  it("is a temporary one of its own, in every variable that names one", () => {
    expect(realRoots().length).toBeGreaterThan(0);
    // Never the real home or a real data folder, and never holding one.
    for (const root of realRoots()) {
      expect({ root, inTestHome: inside(root, homedir()) }).toEqual({ root, inTestHome: false });
    }
    if (process.platform === "win32") {
      // On a normal Windows profile the temporary folder the test home is made in
      // (`C:\Users\<name>\AppData\Local\Temp`) is inside the profile and %LOCALAPPDATA%, so
      // the home is in those real roots: only through that folder, which the guard allows and
      // which is not all of the root. The rest of the root is refused (see below).
      for (const root of realRoots().filter((root) => inside(homedir(), root))) {
        const through = allowedFolders().filter(
          (folder) =>
            inside(homedir(), folder) && inside(folder, root) && fold(folder) !== fold(root),
        );
        expect({ root, through: through.length > 0 }).toEqual({ root, through: true });
      }
    } else {
      for (const root of realRoots()) expect(inside(homedir(), root)).toBe(false);
    }
    expect(homedir()).toBe(testHome);
    for (const name of [
      "HOME",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
      "XDG_DATA_HOME",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
      "XDG_STATE_HOME",
      "TEMP",
      "TMP",
      "TMPDIR",
    ]) {
      expect({ name, inside: inside(resolve(process.env[name] ?? ""), testHome) }).toEqual({
        name,
        inside: true,
      });
    }
    expect(inside(tmpdir(), testHome)).toBe(true);
  });

  it("is named for Windows the way Windows names a profile", () => {
    const home = "C:\\Users\\tester\\AppData\\Local\\Temp\\an-home-x1";
    const variables = homeVariables(home, "win32");
    expect(variables).toMatchObject({
      HOME: home,
      USERPROFILE: home,
      HOMEDRIVE: "C:",
      HOMEPATH: "\\Users\\tester\\AppData\\Local\\Temp\\an-home-x1",
      APPDATA: `${home}\\AppData\\Roaming`,
      LOCALAPPDATA: `${home}\\AppData\\Local`,
      TEMP: `${home}\\t`,
      TMP: `${home}\\t`,
    });
    expect(variables.HOMESHARE).toBeUndefined();
    expect(homeVariables("/tmp/an-home-x1", "linux")).toMatchObject({
      HOMEDRIVE: undefined,
      HOMEPATH: undefined,
      XDG_DATA_HOME: "/tmp/an-home-x1/.local/share",
    });
  });
});

describe("looking in the real home folder", () => {
  it("is refused and fails the test, naming the path", async () => {
    const path = probe();
    expect(() => existsSync(path)).toThrow(/real home folder/);
    expect(() => readFileSync(path)).toThrow(/real home folder/);
    await expect(readdir(path)).rejects.toThrow(/real home folder/);
    const touches = drainRealHomeTouches();
    expect(touches.map((touch) => touch.path)).toEqual([path, path, path]);
    expect(touches.map((touch) => touch.call)).toEqual([
      "fs.existsSync",
      "fs.readFileSync",
      "fs.promises.readdir",
    ]);
  });

  it("is refused in a Node child too, and the test is told", () => {
    const path = probe();
    const child = spawnSync(
      process.execPath,
      ["-e", `require("node:fs").readFileSync(${JSON.stringify(path)})`],
      { encoding: "utf8" },
    );
    expect(child.status).not.toBe(0);
    expect(child.stderr).toContain("real home folder");
    const touches = drainRealHomeTouches();
    expect(touches.map((touch) => [touch.call, touch.path])).toEqual([["fs.readFileSync", path]]);
    expect(touches[0]?.pid).not.toBe(process.pid);
  });

  it("is refused everywhere in every real root but where the test home and checkout are, real data folders included", () => {
    const rules = realHomeRules();
    for (const call of ["readFile", "writeFile", "mkdir", "readdir", "rm"]) {
      const path = join(homedir(), ".local", "share", "astra-navi", "her.db");
      expect({ call, path, refused: forbiddenPath(rules, call, [path]) }).toEqual({
        call,
        path,
        refused: null,
      });
    }
    // The checkout is allowed wherever it is, also if it is named like a data folder.
    const checkout = resolve(import.meta.dirname, "..");
    for (const root of realRoots()) {
      for (const path of [
        join(root, `astra-guard-probe-${process.pid}`),
        ...DATA_FOLDERS.map((folder) => join(root, folder, "her.db")),
      ].filter((path) => !inside(path, checkout))) {
        expect({ path, reached: forbiddenPath(rules, "readFile", [path])?.reached }).toEqual({
          path,
          reached: "real home",
        });
      }
    }
  });

  it("leaves the checkout and its packages alone, wherever they are", () => {
    expect(
      JSON.parse(readFileSync(resolve(import.meta.dirname, "..", "package.json"), "utf8")),
    ).toHaveProperty("name");
    expect(existsSync(resolve(import.meta.dirname, "..", "node_modules", "vitest"))).toBe(true);
    expect(drainRealHomeTouches()).toEqual([]);
  });
});

describe("on Windows, a network path", () => {
  it("is refused to every test, in every spelling but a local pipe", () => {
    for (const path of [
      "\\\\198.51.100.7\\share\\a.txt",
      "//198.51.100.7/share/a.txt",
      "\\/fileserver/share",
      "/\\fileserver\\share",
      "\\\\?\\UNC\\198.51.100.7\\share",
      "\\??\\UNC\\198.51.100.7\\share",
      "//TODO",
      // Only a pipe as Windows reads it: `..` leaves the pipe folder for a share.
      "\\\\.\\pipe\\..\\UNC\\198.51.100.7\\share",
    ]) {
      expect({ path, refused: isNetworkName(path) }).toEqual({ path, refused: true });
    }
    for (const path of ["\\\\.\\pipe\\astranavi-1", "C:\\Users\\x", "/tmp/x", "relative/x"]) {
      expect({ path, refused: isNetworkName(path) }).toEqual({ path, refused: false });
    }
  });

  it("is refused as the target of a link made with no type, which Windows would look up", () => {
    // Windows stood in. Given no type, Node looks the target up to choose between a file link
    // and a folder link; a test once reached a share that way, and the file failed to load.
    const rules = guardRules({ roots: [] }, true);
    const link = "C:\\work\\link";
    const callback = (): void => undefined;
    for (const target of [
      "\\\\198.51.100.7\\share",
      "//198.51.100.7/tools",
      "\\\\?\\UNC\\198.51.100.7\\share",
    ]) {
      // `symlinkSync` and `promises.symlink`, then `symlink` with a callback.
      for (const args of [
        [target, link],
        [target, link, null],
        [target, link, callback],
        [target, link, undefined, callback],
      ]) {
        expect({ args, refused: forbiddenPath(rules, "symlink", args) }).toEqual({
          args,
          refused: { path: target, reached: "network path", untypedLink: true },
        });
      }
      // Given a type, the target is only text kept in the link: nothing is looked up.
      for (const type of ["dir", "file", "junction"]) {
        expect({ type, refused: forbiddenPath(rules, "symlink", [target, link, type]) }).toEqual({
          type,
          refused: null,
        });
      }
    }
    // A target reached from a link on a share is on the share too.
    expect(
      forbiddenPath(rules, "symlink", ["tools", "\\\\198.51.100.7\\share\\link"])?.reached,
    ).toBe("network path");
    // A local target, by its full name or from the link's folder, is left alone.
    expect(forbiddenPath(rules, "symlink", ["C:\\work\\a", link])).toBeNull();
    expect(forbiddenPath(rules, "symlink", ["..\\a", link])).toBeNull();
    // The test is told what to do instead.
    const refusal = forbiddenPath(rules, "symlink", ["\\\\198.51.100.7\\share", link]);
    expect(refusal && refusalMessage("fs.symlinkSync", refusal)).toMatch(
      /no type was refused[\s\S]*Pass the type as the third argument \("dir" for a folder, "file" for a file\)/,
    );
    // Elsewhere a link's target is never looked up as it is made, so nothing is refused (on a
    // Windows host the guard keeps Windows' rules whatever a test stands in).
    if (process.platform !== "win32") {
      const posixRules = guardRules({ roots: [] }, false);
      expect(forbiddenPath(posixRules, "symlink", ["//198.51.100.7/tools", "/w/link"])).toBeNull();
    }
  });
});

/** The path rules the guard judges by: this system's, and Windows' stood in on any system. */
const PATH_RULES = [
  {
    name: "this system's",
    windows: process.platform === "win32",
    paths: hostPaths,
    home: hostPaths.resolve("/astra-guard/home"),
    system: hostPaths.resolve(process.platform === "win32" ? "/Windows/System32" : "/usr/bin"),
    elsewhere: hostPaths.resolve("/elsewhere"),
  },
  {
    // In mixed case: rules not in the guard's own form refused nothing on Windows.
    name: "Windows'",
    windows: true,
    paths: win32,
    home: "C:\\Astra-Guard\\Home",
    system: "C:\\Windows\\System32",
    elsewhere: "D:\\elsewhere",
  },
];

describe.each(PATH_RULES)("the guard's rules, by $name path rules", (rule) => {
  const { windows, paths, home, system, elsewhere } = rule;
  const { join } = paths;
  const bin = join(home, ".local", "bin");
  const state = guardRules({ roots: [home], lookable: [bin] }, windows);

  it("refuses a glob of the real home, by its pattern or its folder", () => {
    expect(forbiddenPath(state, "glob", [join(home, "*")])?.path).toBe(join(home, "*"));
    expect(forbiddenPath(state, "glob", [["a", join(home, "x", "*")]])?.reached).toBe("real home");
    expect(forbiddenPath(state, "glob", ["*.txt", { cwd: home }])?.path).toBe(home);
    expect(forbiddenPath(state, "glob", ["*.txt", { cwd: elsewhere }])).toBeNull();
  });

  it("lets a path's folders on the way to an allowed or search-path folder be asked about, and nothing in them read", () => {
    const temp = join(home, "AppData", "Local", "Temp");
    const walk = guardRules(
      { roots: [home], allowed: [temp], lookable: [join(home, ".cargo", "bin")] },
      windows,
    );
    // What following links to a program on the search path asks of each folder on the way.
    expect(forbiddenPath(walk, "lstat", [join(home, ".cargo")])).toBeNull();
    // What looking for git's own folder parts asks of each folder above a temporary one.
    for (const part of ["HEAD", "objects", "refs", "commondir", "gitdir", ".git"]) {
      expect(forbiddenPath(walk, "lstat", [join(home, "AppData", "Local", part)])).toBeNull();
    }
    // Anything else there, and any read, is still refused.
    expect(
      forbiddenPath(walk, "lstat", [join(home, "AppData", "Local", "secrets.txt")])?.reached,
    ).toBe("real home");
    expect(forbiddenPath(walk, "readFile", [join(home, "AppData", "Local", "HEAD")])?.reached).toBe(
      "real home",
    );
    expect(forbiddenPath(walk, "readdir", [join(home, ".cargo")])?.reached).toBe("real home");
    expect(forbiddenPath(walk, "lstat", [join(home, ".ssh", "HEAD")])?.reached).toBe("real home");
  });

  it("lets a program be looked for on the search path, and nothing further down", () => {
    expect(forbiddenPath(state, "stat", [join(bin, "tool")])).toBeNull();
    expect(forbiddenPath(state, "readdir", [bin])).toBeNull();
    expect(forbiddenPath(state, "stat", [join(bin, "sub", "secret")])?.reached).toBe("real home");
    expect(forbiddenPath(state, "readFile", [join(bin, "tool")])?.reached).toBe("real home");
    // The home folder itself, or a folder holding it, on PATH is never a place to look; nor is
    // a folder named from wherever a program happens to run.
    const searchPath = [home, system, paths.parse(home).root, bin, "relative"];
    expect(
      lookableFolders(searchPath.join(windows ? ";" : ":"), [home], windows ? "win32" : "linux"),
    ).toEqual([system, bin]);
  });
});

describe("on a Windows profile, where the temporary folder is inside it", () => {
  // Windows stood in, with the folders tests/helpers/testHome.ts writes down on a normal
  // profile: %TEMP% (long form) is in %LOCALAPPDATA%, in %USERPROFILE%, the real home.
  const profile = "C:\\Users\\Tester";
  const appData = win32.join(profile, "AppData", "Roaming");
  const localAppData = win32.join(profile, "AppData", "Local");
  const temp = win32.join(localAppData, "Temp");
  const checkout = win32.join(profile, "Projects", "astra-navi");
  const windowsApps = win32.join(localAppData, "Microsoft", "WindowsApps");
  const roots = [profile, appData, localAppData];
  // The profile is on the search path too, in another case, as Windows lets it be.
  const searchPath = [windowsApps, "c:\\users\\TESTER", "C:\\", "C:\\Windows\\System32"];
  const rules = guardRules(
    {
      roots,
      allowed: [checkout, temp],
      lookable: lookableFolders(searchPath.join(";"), roots, "win32"),
    },
    true,
  );
  /** A test home, made in the temporary folder. */
  const home = win32.join(temp, "h-Ab12Cd");
  const reached = (call: string, path: string): string | null =>
    forbiddenPath(rules, call, [path])?.reached ?? null;
  const CALLS = ["readFile", "writeFile", "mkdir", "readdir", "rm", "stat"];

  it("never takes the profile on the search path for a place to look, in any case", () => {
    expect(lookableFolders(searchPath.join(";"), roots, "win32")).toEqual([
      windowsApps,
      "C:\\Windows\\System32",
    ]);
  });

  it("lets the test home made in it be used, in any spelling, and the checkout", () => {
    for (const path of [
      win32.join(home, ".local", "share", "astra-navi", "her.db"),
      win32.join(home, "Documents", "Astra-Navi", "notes.txt"),
      win32.join(home, "AppData", "Roaming", "astra-navi", "config.json"),
      "c:/users/tester/appdata/local/temp/h-ab12cd/t/x",
      win32.join(checkout, "package.json"),
    ]) {
      for (const call of CALLS) {
        expect({ path, call, reached: reached(call, path) }).toEqual({ path, call, reached: null });
      }
    }
  });

  it("refuses the rest of the profile", () => {
    for (const path of [
      profile,
      win32.join(profile, "Documents", "notes.txt"),
      win32.join(profile, ".ssh", "id_ed25519"),
      win32.join(localAppData, "Google", "Chrome", "User Data", "Default", "Cookies"),
      win32.join(appData, "Microsoft", "Credentials", "x"),
      // Beside the temporary folder, its name starting the same, and out of it by `..`.
      win32.join(localAppData, "Temp2", "x"),
      `${temp}\\..\\secrets.txt`,
      `${home}\\..\\..\\secrets.txt`,
    ]) {
      for (const call of ["readFile", "writeFile", "readdir"]) {
        expect({ path, call, reached: reached(call, path) }).toEqual({
          path,
          call,
          reached: "real home",
        });
      }
    }
  });

  it("refuses every real data folder, in any case, with either slash, by any name for it", () => {
    const folders = [
      win32.join(appData, "astra-navi"),
      win32.join(appData, "ai-chan"),
      win32.join(localAppData, "astra-navi"),
      win32.join(localAppData, "ai-chan"),
      win32.join(profile, "Documents", "Astra-Navi"),
      win32.join(profile, "Documents", "AI-chan"),
      win32.join(profile, ".local", "share", "astra-navi"),
      win32.join(profile, ".local", "share", "ai-chan"),
    ];
    for (const folder of folders) {
      for (const path of [
        folder,
        win32.join(folder, "her.db"),
        folder.toUpperCase(),
        folder.replace(/\\/g, "/").toLowerCase(),
        // Out of the test home by `..`.
        `${home}\\..\\..\\..\\..\\${folder.slice(profile.length + 1)}\\her.db`,
      ]) {
        for (const call of CALLS) {
          expect({ path, call, reached: reached(call, path) }).toEqual({
            path,
            call,
            reached: "real home",
          });
        }
      }
      // By a device name, or as a share of this machine: refused as names on another machine.
      for (const path of [`\\\\?\\${folder}`, `\\\\localhost\\C$\\${folder.slice(3)}`]) {
        expect({ path, reached: reached("readFile", path) }).toEqual({
          path,
          reached: "network path",
        });
      }
    }
  });
});

describe("the guard's rules", () => {
  it("is installed in a test running in a worker thread of the runner's own process", () => {
    expect(isTestRunnerThread("/x/node_modules/vitest/vitest.mjs", true)).toBe(true);
    expect(isTestRunnerThread("/x/node_modules/vitest/vitest.mjs", false)).toBe(false);
    expect(isTestRunnerThread("/x/node_modules/vitest/dist/workers/forks.js", true)).toBe(false);
  });

  it("refuses a real glob under the real home in this process", async () => {
    const { globSync } = await import("node:fs");
    const root = realRoots()[0] ?? "/nonexistent";
    const pattern = join(root, `astra-guard-probe-${process.pid}`, "*");
    expect(() => globSync(pattern)).toThrow(/real home folder/);
    expect(drainRealHomeTouches().map((touch) => touch.path)).toEqual([pattern]);
  });
});
