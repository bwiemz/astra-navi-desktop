import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMPILED_CODE_DIR } from "../src/core/programStart.ts";
import { isSensitivePath } from "../src/core/riskRules/pathRiskRules.ts";
import { userCacheDir } from "../src/core/transientDirs.ts";
import { KEEPS_POSIX_MODES } from "./helpers/posixModes.ts";
import { testLimit } from "./helpers/testLimit.ts";

const run = promisify(execFile);
const START = pathToFileURL(join(import.meta.dirname, "../src/core/programStart.ts")).href;

let root: string;
let cache: string;
let builds: string;
let program: string;

/** Starts a program of its own the way `src/entry/*` do, then runs `then` in it. */
async function start(
  then = "",
  options: { program?: string; startedAfterMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, ASTRA_NAVI_CACHE_DIR: cache, ...options.env };
  if (!("NODE_COMPILE_CACHE" in (options.env ?? {}))) delete env["NODE_COMPILE_CACHE"];
  delete env["NODE_DISABLE_COMPILE_CACHE"];
  delete env["NODE_V8_COVERAGE"];
  const code = `
    import v8 from "node:v8";
    const { prepareProgramStart } = await import(${JSON.stringify(START)});
    const folder = prepareProgramStart(${JSON.stringify({
      program: options.program ?? program,
      startedAfterMs: options.startedAfterMs,
    })});
    const { answer } = await import(${JSON.stringify(pathToFileURL(options.program ?? program).href)});
    if (answer !== 42) throw new Error("the program did not load");
    ${then}
    console.log("folder=" + folder);`;
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", code], { env });
  return stdout;
}

const folderIn = (out: string): string | null => {
  const folder = /^folder=(.*)$/m.exec(out)?.[1];
  if (folder === undefined) throw new Error(`no answer: ${out}`);
  return folder === "null" ? null : folder;
};

/** The compiled code in a build's folder: one file for each source file. */
const compiledIn = (folder: string): string[] =>
  readdirSync(folder).flatMap((version) =>
    readdirSync(join(folder, version)).map((name) => join(folder, version, name)),
  );

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "astranavi-start-"));
  cache = join(root, "cache");
  builds = join(cache, COMPILED_CODE_DIR);
  program = join(root, "program.mjs");
  await writeFile(program, "export const answer = 42;\n");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("the compiled code her programs keep", { timeout: testLimit(30_000) }, () => {
  it("is kept in a folder of this user's only, and found again", async () => {
    const folder = folderIn(await start());
    if (folder === null) throw new Error("nothing was kept");
    expect(folder.startsWith(builds)).toBe(true);
    const kept = compiledIn(folder);
    expect(kept.length).toBeGreaterThan(0);
    if (KEEPS_POSIX_MODES) {
      for (const path of [cache, builds, folder]) expect(statSync(path).mode & 0o777).toBe(0o700);
    }
    const before = kept.map((file) => statSync(file).mtimeMs);
    expect(folderIn(await start())).toBe(folder);
    // Code that was taken from there is not written again.
    expect(compiledIn(folder)).toEqual(kept);
    expect(kept.map((file) => statSync(file).mtimeMs)).toEqual(before);
  });

  it("is written while the program still runs, in a form the next start takes", async () => {
    const seen = await start(
      `await new Promise((resolve) => setTimeout(resolve, 600));
       const { readdirSync } = await import("node:fs");
       console.log("kept=" + readdirSync(folder).flatMap((v) => readdirSync(folder + "/" + v)).length);
       console.log("folder=" + folder);
       process.reallyExit(0);`,
      { startedAfterMs: 100 },
    );
    expect(Number(/^kept=(\d+)$/m.exec(seen)?.[1])).toBeGreaterThan(0);
    const folder = folderIn(seen);
    if (folder === null) throw new Error("nothing was kept");
    const files = compiledIn(folder);
    const before = files.map((file) => statSync(file).mtimeMs);
    await start();
    expect(files.map((file) => statSync(file).mtimeMs)).toEqual(before);
  });

  it("is another build's own, and that of old builds goes", async () => {
    const first = folderIn(await start());
    await writeFile(program, "export const answer = 40 + 2;\n");
    const second = folderIn(await start());
    expect(second).not.toBe(first);
    expect(readdirSync(builds)).toHaveLength(2);
    // Not hers, so not hers to clear.
    await mkdir(join(builds, "something-else"));
    for (let n = 0; n < 3; n += 1) {
      const old = join(builds, String(n).repeat(16));
      await mkdir(old);
      await utimes(old, 1_000 + n, 1_000 + n);
    }
    await writeFile(program, "export const answer = 6 * 7;\n");
    const third = folderIn(await start());
    expect(readdirSync(builds).map((name) => join(builds, name)).sort()).toEqual(
      [first, second, third, join(builds, "something-else")].sort(),
    );
  });

  it("is never used by a packaged app", async () => {
    const inside = join(root, "resources", "app.asar", "out", "cli", "program.mjs");
    await mkdir(join(inside, ".."), { recursive: true });
    await writeFile(inside, "export const answer = 42;\n");
    expect(folderIn(await start("", { program: inside }))).toBeNull();
    expect(existsSync(cache)).toBe(false);
  });

  it.runIf(KEEPS_POSIX_MODES)("is not used where another account could reach it", async () => {
    await mkdir(builds, { recursive: true, mode: 0o700 });
    await chmod(cache, 0o700);
    await chmod(builds, 0o755);
    expect(folderIn(await start())).toBeNull();
    await chmod(builds, 0o700);
    await chmod(cache, 0o775);
    expect(folderIn(await start())).toBeNull();
    expect(readdirSync(builds)).toEqual([]);
    await chmod(cache, 0o755);
    expect(folderIn(await start())).not.toBeNull();
  });

  it.runIf(KEEPS_POSIX_MODES)("is not used through a link", async () => {
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere, { mode: 0o700 });
    await mkdir(cache, { mode: 0o700 });
    await symlink(elsewhere, builds);
    expect(folderIn(await start())).toBeNull();
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("is left to the one who set another folder up", async () => {
    const own = join(root, "own");
    expect(folderIn(await start("", { env: { NODE_COMPILE_CACHE: own } }))).toBeNull();
    expect(existsSync(cache)).toBe(false);
  });

  it("is a place her tools ask before they touch, on every system", () => {
    const homes = {
      linux: "/home/someone",
      darwin: "/Users/someone",
      win32: "C:\\Users\\someone",
    } as const;
    for (const [platform, homeDir] of Object.entries(homes)) {
      const options = { platform: platform as keyof typeof homes, homeDir, env: {} };
      const folder = `${userCacheDir(options)}/${COMPILED_CODE_DIR}`;
      expect(isSensitivePath(folder), folder).toBe(true);
      expect(isSensitivePath(`${folder}/0123456789abcdef/v24/1a2b`), folder).toBe(true);
    }
    expect(isSensitivePath(`/mnt/big/my-cache/${COMPILED_CODE_DIR}/0123456789abcdef`)).toBe(true);
    expect(isSensitivePath("/home/someone/projects/compiled-code/a.js")).toBe(false);
  });
});

describe("the young heap", { timeout: testLimit(30_000) }, () => {
  // Kept objects, which are what makes V8 give new ones more room.
  const FILL = `
    const mb = () => v8.getHeapSpaceStatistics()
      .find((space) => space.space_name === "new_space").space_size / 1048576;
    const fill = () => { const kept = []; for (let i = 0; i < 400_000; i += 1) kept.push({ i, s: "x" + i }); return kept.length; };
    fill();
    console.log("starting=" + mb());`;
  const megabytes = (out: string, when: string): number =>
    Number(new RegExp(`^${when}=(.*)$`, "m").exec(out)?.[1]);

  it("stays small while the program starts, and may grow after that", async () => {
    const out = await start(
      `${FILL}
       await new Promise((resolve) => setTimeout(resolve, 300));
       fill(); fill();
       console.log("started=" + mb());`,
      { startedAfterMs: 200 },
    );
    expect(megabytes(out, "starting")).toBeLessThanOrEqual(4);
    expect(megabytes(out, "started")).toBeGreaterThan(8);
  });
});
