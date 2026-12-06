import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { bwrapRequired } from "./helpers/bwrap.ts";
import { nodeTooOldMessage } from "./requireNode.ts";
import {
  assertWindowsPrograms,
  missingProgramsMessage,
  missingWindowsPrograms,
  WINDOWS_TEST_PROGRAMS,
} from "./requirePrograms.ts";

const repoRoot = dirname(import.meta.dirname);

describe("Node version guard for the test suites", () => {
  it("stops on a Node older than the engines floor, saying what to do", () => {
    const message = nodeTooOldMessage("22.12.0", ">=24");
    expect(message).toContain("These tests need Node >=24");
    expect(message).toContain("this is Node 22.12.0");
    expect(message).toContain("Switch to Node 24 or later (for example `nvm use 24`");
    expect(nodeTooOldMessage("24.1.0", ">=v24.2")).toContain(
      "Switch to Node 24.2 or later (for example `nvm use 24`",
    );
  });

  it("compares minor and patch parts, not only the major", () => {
    expect(nodeTooOldMessage("24.1.9", ">=24.2")).not.toBeNull();
    expect(nodeTooOldMessage("24.2.0", ">=24.2")).toBeNull();
    expect(nodeTooOldMessage("24.2.0", ">=24.2.1")).not.toBeNull();
    expect(nodeTooOldMessage("v24.2.1", ">=24.2.1")).toBeNull();
  });

  it("lets a Node at or above the floor through", () => {
    expect(nodeTooOldMessage("24.0.0", ">=24")).toBeNull();
    expect(nodeTooOldMessage("24.19.0", ">=24")).toBeNull();
    expect(nodeTooOldMessage("26.1.0", " >= 24 ")).toBeNull();
  });

  it("stops nothing when the engines range is not a plain >= floor", () => {
    expect(nodeTooOldMessage("18.0.0", "")).toBeNull();
    expect(nodeTooOldMessage("18.0.0", "^24 || ^26")).toBeNull();
    expect(nodeTooOldMessage("18.0.0", ">=24 <27")).toBeNull();
  });
});

describe("When a missing bubblewrap sandbox fails tests instead of skipping them", () => {
  it("fails them in CI on Linux", () => {
    expect(bwrapRequired({ CI: "true" }, "linux")).toBe(true);
    expect(bwrapRequired({ CI: "1" }, "linux")).toBe(true);
    expect(bwrapRequired({ CI: " TRUE " }, "linux")).toBe(true);
  });

  it("skips them outside CI, and on other platforms", () => {
    expect(bwrapRequired({}, "linux")).toBe(false);
    expect(bwrapRequired({ CI: "" }, "linux")).toBe(false);
    expect(bwrapRequired({ CI: "0" }, "linux")).toBe(false);
    expect(bwrapRequired({ CI: "false" }, "linux")).toBe(false);
    expect(bwrapRequired({ CI: "true" }, "darwin")).toBe(false);
    expect(bwrapRequired({ CI: "true" }, "win32")).toBe(false);
  });
});

describe("Programs the suites run on Windows", () => {
  const usrBin = "C:\\Program Files\\Git\\usr\\bin";
  const gitCmd = "C:\\Program Files\\Git\\cmd";
  const sslBin = "C:\\Program Files\\OpenSSL\\bin";
  const files = new Set([
    win32.join(usrBin, "sh.exe"),
    win32.join(usrBin, "printf.exe"),
    win32.join(usrBin, "sleep.exe"),
    win32.join(gitCmd, "git.exe"),
    win32.join(sslBin, "openssl.exe"),
  ]);
  const isFile = (path: string): boolean => files.has(path);
  const names = WINDOWS_TEST_PROGRAMS.map((program) => program.name);

  it("finds each in a PATH folder, by its name with .exe added, however PATH is spelt", () => {
    const path = [usrBin, `"${gitCmd}"`, "", ` ${sslBin} `].join(";");
    expect(missingWindowsPrograms(names, { Path: path }, isFile)).toEqual([]);
    expect(missingWindowsPrograms(names, { PATH: path }, isFile)).toEqual([]);
  });

  it("names every one no PATH folder holds", () => {
    expect(missingWindowsPrograms(names, { Path: sslBin }, isFile)).toEqual([
      "git",
      "sh",
      "printf",
      "sleep",
    ]);
    expect(missingWindowsPrograms(names, {}, isFile)).toEqual(names);
    // A folder that is not on PATH does not count, whatever it holds.
    expect(missingWindowsPrograms(["sh"], { Path: "C:\\Windows\\System32" }, isFile)).toEqual([
      "sh",
    ]);
  });

  it("stops with one message: what is missing, why it is needed, and where Git keeps it", () => {
    const message = missingProgramsMessage(["printf", "openssl"]);
    expect(message).toContain("These tests run programs that are not on PATH: printf, openssl.");
    expect(message).toContain("Nothing was run.");
    expect(message).toContain("printf: her test commands write files with it");
    expect(message).toContain("openssl: her Station makes its certificate with it");
    expect(message).not.toContain("git: ");
    expect(message).toContain("Run them from Git Bash, or add <Git>\\usr\\bin and <Git>\\cmd");
    expect(missingProgramsMessage([])).toBeNull();
  });

  it("are checked on Windows only, as the configs load", () => {
    expect(() => assertWindowsPrograms("win32", { Path: usrBin }, isFile)).toThrow(
      /^These tests run programs that are not on PATH: git, openssl\. Nothing was run\./,
    );
    expect(() =>
      assertWindowsPrograms("win32", { Path: [usrBin, gitCmd, sslBin].join(";") }, isFile),
    ).not.toThrow();
    expect(() => assertWindowsPrograms("linux", {}, () => false)).not.toThrow();
    expect(() => assertWindowsPrograms("darwin", {}, () => false)).not.toThrow();
  });

  it("in a real run: stops with that message as its only error, saying nothing of test files", async () => {
    const require = createRequire(import.meta.url);
    const vitestCli = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
    const run = await new Promise<{ code: number | null; output: string }>((resolve) => {
      execFile(
        process.execPath,
        [vitestCli, "run", "--config", "tests/fixtures/requirePrograms/vitest.config.ts"],
        { cwd: repoRoot, env: { ...process.env, NO_COLOR: "1", CI: "" }, timeout: 60_000 },
        (error, stdout, stderr) => {
          const code = error && typeof error.code === "number" ? error.code : error ? null : 0;
          resolve({ code, output: `${stdout}\n${stderr}` });
        },
      );
    });
    expect(run.code, run.output).toBe(1);
    expect(run.output).toContain(
      "These tests run programs that are not on PATH: git, sh, printf, sleep, openssl. Nothing was run.",
    );
    // A global setup that throws was reported only after these, which are not the reason.
    expect(run.output).not.toMatch(/No test files found|include:|Unhandled Error|Test Files/);
  }, 90_000);
});
