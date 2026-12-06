/**
 * A test file's home folder is removed when the file ends, on Windows too. A full Windows run
 * left twenty homes behind in %TEMP%. The setup's two cleanups run one after the other and
 * Vitest stops at the first that throws: the data folder's came first, and on Windows its
 * removal failed while anything still held a file there (a file still open, a process still
 * working in it), so the home's never ran. Nothing stopped the processes a test that timed out
 * left running in its home, and nothing waited for a file to be let go.
 *
 * Shown through a Vitest of its own, with the real setup files, over fixtures that leave such
 * things behind (tests/fixtures/testHome).
 */
import { execFile } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { LEFT_BEHIND_REPORT_ENV, type LeftBehind } from "./fixtures/testHome/report.ts";
import { removePatiently } from "./helpers/testHome.ts";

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

      // Where a folder can be held (see the fixture): what still cannot be removed is left,
      // and named by the home's own cleanup, which is the one that writes that warning. The
      // data folder's cleanup failing first no longer keeps it from running.
      const held = left.find((entry) => entry.file === "heldInDataFolder");
      if (CAN_HOLD) {
        expect(held, run.output).toBeDefined();
        expect(run.output).toContain(
          `Test home NOT removed: ${held?.home} is left behind by tests/fixtures/testHome/heldInDataFolder.fixture.ts`,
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
