import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openTransientDirs } from "../src/core/transientDirs.ts";

/**
 * `npm run eval` gives each run a data folder of its own in a temporary place, so its
 * transient folders (named after that data folder) are never swept by a later run: the run
 * must let go of them itself, however it ends. The eval itself loads a model and is not run
 * here; what it calls is, and the script is read to show it calls it.
 */

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("the eval run lets go of its transient folders", () => {
  it("releaseSync removes what this instance made in both places, when there is no time to wait", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-eval-transient-"));
    tempDirs.push(root);
    const options = { runtimeDir: join(root, "run"), cacheDir: join(root, "cache") };
    const dirs = await openTransientDirs(join(root, "data"), options);
    const other = await openTransientDirs(join(root, "data"), {
      ...options,
      pid: 4242,
      isProcessAlive: () => true,
    });
    for (const made of [dirs, other]) {
      await mkdir(join(made.scratch, "sight"), { recursive: true });
      await writeFile(join(made.scratch, "sight", "screen.png"), "x");
      await mkdir(made.workspaces, { recursive: true });
      await writeFile(join(made.workspaces, "w.conf"), "x");
    }

    dirs.releaseSync();
    expect(existsSync(dirs.scratch)).toBe(false);
    expect(existsSync(dirs.workspaces)).toBe(false);
    // Another instance's folders are not this one's to remove.
    expect(existsSync(join(other.scratch, "sight", "screen.png"))).toBe(true);
    other.releaseSync();
    // Once nothing is left, the data folder's own folders go too.
    expect(readdirSync(join(root, "run"))).toEqual([]);
    expect(readdirSync(join(root, "cache", "run"))).toEqual([]);
  });

  it("scripts/eval.ts releases them in a finally on the way out, and synchronously if the process exits another way", () => {
    const script = readFileSync(join(import.meta.dirname, "..", "scripts", "eval.ts"), "utf8");
    const opened = script.indexOf("const transient = await openTransientDirs(");
    expect(opened).toBeGreaterThan(-1);
    // Registered straight after the folders are worked out, before anything can throw.
    const after = script.slice(opened, opened + 400);
    expect(after).toMatch(/process\.on\("exit", \(\) => transient\.releaseSync\(\)\);/);
    // The one way a run ends on purpose lets go of them, whatever happened before.
    const finish = script.slice(script.indexOf("function finish(code: number)"));
    expect(finish).toMatch(
      /\} finally \{\s*await transient\.release\(\)\.catch\(\(\) => undefined\);\s*\}\s*process\.exit\(code\);/,
    );
  });
});
