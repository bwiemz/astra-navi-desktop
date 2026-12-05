/**
 * `astra` is often run through a link to its entry file (a launcher in a folder on the search
 * path). The entry file decides whether it was run directly by comparing real file names; it
 * used to name itself by its URL's path, which keeps `%20` for a space (and on Windows has a
 * `/` before the drive), so in a checkout whose path holds a space, and on every Windows
 * checkout, a run through a link printed nothing and did nothing.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";

const entry = resolve(import.meta.dirname, "..", "src", "cli", "index.ts");
const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it.skipIf(process.platform === "win32")(
  "runs when started through a link, from a folder whose name has a space",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "astra-cli-link-"));
    made.push(dir);
    const bin = join(dir, "my tools");
    mkdirSync(bin);
    const link = join(bin, "astra");
    symlinkSync(entry, link);
    const run = spawnSync(process.execPath, [link, "help"], { encoding: "utf8", timeout: 60_000 });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/astra/i);
  },
);
