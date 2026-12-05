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
import { join, resolve, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isNetworkName, REAL_HOME_ROOTS_ENV } from "./helpers/realHomeGuard.ts";
import { drainRealHomeTouches, homeVariables, testHome } from "./helpers/testHome.ts";

const realRoots = (): string[] => JSON.parse(process.env[REAL_HOME_ROOTS_ENV] ?? "[]") as string[];
const inside = (path: string, folder: string): boolean =>
  path === folder || path.startsWith(`${folder}${sep}`);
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
    for (const root of realRoots()) expect(inside(homedir(), root)).toBe(false);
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
    ]) {
      expect({ path, refused: isNetworkName(path) }).toEqual({ path, refused: true });
    }
    for (const path of ["\\\\.\\pipe\\astranavi-1", "C:\\Users\\x", "/tmp/x", "relative/x"]) {
      expect({ path, refused: isNetworkName(path) }).toEqual({ path, refused: false });
    }
  });
});
