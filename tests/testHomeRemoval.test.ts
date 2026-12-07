/**
 * A test file's home folder is removed when the file ends, on Windows too. A full Windows run
 * left twenty homes behind in %TEMP%. The setup's two cleanups run one after the other and
 * Vitest stops at the first that throws: the data folder's came first, and on Windows its
 * removal failed while anything still held a file there (a file still open, a process still
 * working in it), so the home's never ran. Nothing stopped the processes a test that timed out
 * left running in its home, and nothing waited for a file to be let go.
 *
 * A later Windows run still left a home for each of seven files whose tests were all skipped:
 * Vitest runs no hook for such a file, the setup's cleanup included, while the setup module has
 * already made its home. So each home is written down for the run, which removes those still
 * there when it ends (tests/helpers/testHomeLedger.ts).
 *
 * Shown through a Vitest of its own, with the real setup files, over fixtures that leave such
 * things behind (tests/fixtures/testHome).
 */
import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { LEFT_BEHIND_REPORT_ENV, type LeftBehind } from "./fixtures/testHome/report.ts";
import { removePatiently } from "./helpers/testHome.ts";
import { recordTestHome, removeHomesLeft, TEST_HOME_LEDGER_ENV } from "./helpers/testHomeLedger.ts";

const escapeRegExp = (text = ""): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const repoRoot = dirname(import.meta.dirname);
/** Whether a folder can be held here as the fixture holds it: not on Windows, not as root. */
const CAN_HOLD = process.platform !== "win32" && process.getuid?.() !== 0;
/** The folders tests/setup.ts gives each file, or keeps when a caller set them. */
const OWN_FOLDER_VARIABLES = [
  "ASTRA_NAVI_DATA_DIR",
  "AI_CHAN_DATA_DIR",
  "ASTRA_NAVI_WORKSPACE",
  "AI_CHAN_WORKSPACE",
  "ASTRA_NAVI_WORKSPACE_DIR",
  "AI_CHAN_WORKSPACE_DIR",
  "ASTRA_NAVI_CACHE_DIR",
  "ASTRA_NAVI_RUNTIME_DIR",
];

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("a test file's home folder, when the file ends", () => {
  it("is removed once the processes the file left running are stopped; what cannot be is named", async () => {
    const require = createRequire(import.meta.url);
    const vitestCli = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
    const report = join(tmpdir(), "left-behind.jsonl");
    writeFileSync(report, "");
    // Started as a run is started: the folders this file was given are not handed on, so the
    // setup makes the fixtures' own, in their homes.
    const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1", CI: "" };
    for (const name of OWN_FOLDER_VARIABLES) Reflect.deleteProperty(env, name);
    env[LEFT_BEHIND_REPORT_ENV] = report;
    const run = await new Promise<{ code: number | null; output: string }>((resolve) => {
      execFile(
        process.execPath,
        [vitestCli, "run", "--config", "tests/fixtures/testHome/vitest.config.ts"],
        { cwd: repoRoot, env, timeout: 90_000 },
        (error, stdout, stderr) => {
          const code = error && typeof error.code === "number" ? error.code : error ? null : 0;
          resolve({ code, output: `${stdout}\n${stderr}` });
        },
      );
    });
    const left = readFileSync(report, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LeftBehind);
    try {
      // A home that is left behind is said so loudly, and does not fail tests that passed.
      expect(run.code, run.output).toBe(0);

      const child = left.find((entry) => entry.file === "childInHome");
      expect(child?.pid, run.output).toBeTypeOf("number");
      const pid = child?.pid ?? 0;
      // The process left running in the home was stopped, and the run was told which, and
      // by which file.
      expect(alive(pid)).toBe(false);
      expect(run.output).toMatch(
        new RegExp(
          `childInHome\\.fixture\\.ts started were still running when it ended[^\\n]*\\b${pid}\\b`,
        ),
      );
      // And then the home was removed with everything in it.
      expect(existsSync(child?.home ?? "")).toBe(false);

      // A file whose every test was skipped runs no cleanup of its own (Vitest runs no hook
      // there), yet the setup made its home: the run removed it when it ended. Where a folder
      // cannot be held (Windows, root), the held-folder fixture is skipped as well.
      const skippedFiles = process.platform !== "win32" && process.getuid?.() !== 0 ? 1 : 2;
      expect(run.output).toMatch(new RegExp(`Test Files .*\\b${skippedFiles} skipped\\b`));
      const skipped = left.find((entry) => entry.file === "skippedFile");
      expect(skipped?.home, run.output).toBeTypeOf("string");
      expect(existsSync(skipped?.home ?? "")).toBe(false);

      // Where a folder can be held (see the fixture): what still cannot be removed is left,
      // and named by the home's own cleanup, which is the one that writes that warning. The
      // data folder's cleanup failing first no longer keeps it from running. The run tries
      // once more when it ends, and names it again.
      const held = left.find((entry) => entry.file === "heldInDataFolder");
      if (CAN_HOLD) {
        expect(held, run.output).toBeDefined();
        expect(run.output).toContain(
          `Test home NOT removed: ${held?.home} is left behind by tests/fixtures/testHome/heldInDataFolder.fixture.ts`,
        );
        expect(run.output).toMatch(
          new RegExp(`Test homes NOT removed when the run ended[^\\n]*${escapeRegExp(held?.home)}`),
        );
        expect(existsSync(held?.held ?? "")).toBe(true);
      } else {
        expect(held).toBeUndefined();
      }
    } finally {
      // What this test left on purpose: let the held folder go, so that this file's own home
      // takes it (the fixtures' homes were made in it); stop the process if it still runs.
      for (const entry of left) {
        if (entry.held && existsSync(entry.held)) chmodSync(entry.held, 0o700);
        if (entry.pid !== undefined && alive(entry.pid)) process.kill(entry.pid, "SIGKILL");
      }
    }
  }, 120_000);

  it("is tried again while something still holds a file in it, with whatever code Windows gives", async () => {
    const tried: string[] = [];
    const heldTwice = (folder: string): void => {
      tried.push(folder);
      if (tried.length <= 2) {
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${folder}'`), {
          code: tried.length === 1 ? "EBUSY" : "EPERM",
        });
      }
    };
    expect(await removePatiently("home-a", heldTwice, [1, 1, 1])).toBeNull();
    expect(tried).toEqual(["home-a", "home-a", "home-a"]);

    // Held for good: tried once and once more after each wait, then the last failure is given.
    tried.length = 0;
    const heldForGood = (folder: string): void => {
      tried.push(folder);
      throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${folder}'`), {
        code: "ENOTEMPTY",
      });
    };
    const failure = await removePatiently("home-b", heldForGood, [1, 1]);
    expect(failure?.message).toMatch(/^ENOTEMPTY/);
    expect(tried).toEqual(["home-b", "home-b", "home-b"]);
  });
});

describe("the homes a run removes when it ends", () => {
  it("are the ones its files wrote down and that are still the folders they made, and no other", async () => {
    // A temporary folder of the run's own, with its list, as the global setup makes them.
    const runTemp = mkdtempSync(join(tmpdir(), "run-"));
    const ledger = mkdtempSync(join(runTemp, "astra-test-homes-"));
    const env = { [TEST_HOME_LEDGER_ENV]: ledger };
    const make = (name: string, under = runTemp): string => {
      const home = join(under, name);
      mkdirSync(join(home, "t"), { recursive: true });
      writeFileSync(join(home, "t", "left.txt"), "left by a file that never cleaned up");
      return home;
    };
    // A file skipped, whose home is still there.
    const skipped = make("h-Skip01");
    recordTestHome(skipped, env);
    // A file that removed its own home.
    const removed = make("h-Gone02");
    recordTestHome(removed, env);
    rmSync(removed, { recursive: true });
    // A home removed, and a folder of the same name made since by something else.
    const remade = make("h-Same03");
    recordTestHome(remade, env);
    rmSync(remade, { recursive: true });
    mkdirSync(remade);
    // Another run's home, never written down here.
    const another = make("h-Else04");
    // Written down, but not a home in the run's temporary folder.
    const elsewhere = make("h-Away05", mkdtempSync(join(tmpdir(), "elsewhere-")));
    recordTestHome(elsewhere, env);
    const notAHome = make("data");
    recordTestHome(notAHome, env);
    // The network guard's log folder of a skipped file, written down as its home is.
    const guardLog = make("astra-navi-netguard-Ab12Cd");
    recordTestHome(guardLog, env);
    // A name like theirs that is not one (her own runtime folder): never removed.
    const lookAlike = make("astra-navi-runtime-1000");
    recordTestHome(lookAlike, env);

    const left = await removeHomesLeft(ledger, runTemp);

    expect(existsSync(skipped)).toBe(false);
    expect(existsSync(remade)).toBe(true);
    expect(existsSync(another)).toBe(true);
    expect(existsSync(elsewhere)).toBe(true);
    expect(existsSync(notAHome)).toBe(true);
    expect(existsSync(guardLog)).toBe(false);
    expect(existsSync(lookAlike)).toBe(true);
    // What it would not remove is named; what was not its own to name is not.
    expect(left.sort()).toEqual(
      [
        `${elsewhere}: not a test home in ${runTemp}, so not removed`,
        `${notAHome}: not a test home in ${runTemp}, so not removed`,
        `${lookAlike}: not a test home in ${runTemp}, so not removed`,
      ].sort(),
    );
  });

  it("names what it could not remove, and never throws", async () => {
    const runTemp = mkdtempSync(join(tmpdir(), "run-"));
    const ledger = mkdtempSync(join(runTemp, "astra-test-homes-"));
    const home = join(runTemp, "h-Held06");
    mkdirSync(home);
    recordTestHome(home, { [TEST_HOME_LEDGER_ENV]: ledger });
    const held = async (): Promise<Error | null> => new Error("EBUSY: resource busy or locked");
    expect(await removeHomesLeft(ledger, runTemp, held)).toEqual([
      `${home} (EBUSY: resource busy or locked)`,
    ]);
    expect(existsSync(home)).toBe(true);
    expect(await removeHomesLeft(join(runTemp, "no-such-list"), runTemp)).toEqual([
      expect.stringMatching(/^The list of test homes \(.*no-such-list\) could not be read/),
    ]);
    // A list that cannot be written to fails no file: its own cleanup still runs.
    expect(() =>
      recordTestHome(home, { [TEST_HOME_LEDGER_ENV]: join(runTemp, "no-such-list") }),
    ).not.toThrow();
  });

  it("is kept by every Vitest config whose files get a home of their own", () => {
    const configs = globSync(["vitest*.config.ts", "tests/fixtures/*/vitest.config.ts"], {
      cwd: repoRoot,
    });
    const makingHomes = configs.filter((config) =>
      readFileSync(join(repoRoot, config), "utf8").includes('"./tests/setup.ts"'),
    );
    expect(makingHomes.length).toBeGreaterThanOrEqual(3);
    for (const config of makingHomes) {
      expect(readFileSync(join(repoRoot, config), "utf8"), config).toMatch(
        /globalSetup: \[[^\]]*"\.\/tests\/helpers\/testHomeLedger\.ts"/,
      );
    }
  });
});
