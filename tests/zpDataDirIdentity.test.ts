import { existsSync, readdirSync } from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Whether a path lies in the data folder is decided by what the system would reach, not by
 * how the path is spelled: the deepest folder on the way that exists, and each one above it,
 * is compared with the data folder by device and inode.
 *
 * A case-insensitive file system cannot be made on Linux without root, so this file stands
 * one in: under `ci.root`, `realpath`, `stat` and `lstat` find each name whatever its case,
 * and `realpath` gives the path back spelled as asked (as a file system that does not put
 * names in their stored case would). The case-insensitive case itself was not run on a real
 * file system of that kind.
 */
const ci = vi.hoisted(() => ({ root: "", statCalls: [] as string[] }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof NodeFsPromises>();
  /** `path` with each name under `ci.root` replaced by the one on disk that matches it. */
  const fold = (path: string): string => {
    const abs = resolve(path);
    if (!ci.root || !abs.startsWith(`${ci.root}${sep}`)) return abs;
    let at = ci.root;
    for (const part of abs.slice(ci.root.length + 1).split(sep)) {
      let names: string[] = [];
      try {
        names = readdirSync(at);
      } catch {
        // Not a folder (or not there): the rest is joined as it is.
      }
      at = join(at, names.find((name) => name.toLowerCase() === part.toLowerCase()) ?? part);
    }
    return at;
  };
  const inRoot = (path: string): boolean =>
    ci.root !== "" && resolve(path).startsWith(`${ci.root}${sep}`);
  return {
    ...real,
    realpath: async (path: string, ...rest: unknown[]) => {
      if (!inRoot(path)) return real.realpath(path, ...(rest as []));
      await real.realpath(fold(path));
      return resolve(path);
    },
    stat: (path: string, ...rest: unknown[]) => {
      if (inRoot(path)) ci.statCalls.push(resolve(path));
      return real.stat(inRoot(path) ? fold(path) : path, ...(rest as []));
    },
    lstat: (path: string, ...rest: unknown[]) =>
      real.lstat(inRoot(path) ? fold(path) : path, ...(rest as [])),
  };
});

import { ExportTargetRefusedError, writeExportFile } from "../src/core/exportFiles.ts";
import { isInsideDataDir } from "../src/core/transientDirs.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  ci.root = "";
  ci.statCalls.length = 0;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function rig(): Promise<{ root: string; dataDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "astra-zp-identity-"));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  await mkdir(join(dataDir, "inner"), { recursive: true });
  return { root, dataDir };
}

describe("isInsideDataDir compares what exists by device and inode", () => {
  it("refuses a differently-cased path into the data folder whose tail does not exist yet, on a stand-in case-insensitive file system", async () => {
    const { root, dataDir } = await rig();
    ci.root = root;
    const target = join(root, "DATA", "Not-Yet", "page.md");
    // Text alone says outside: no name in it is the data folder's as spelled.
    expect(target.startsWith(`${dataDir}${sep}`)).toBe(false);

    expect(await isInsideDataDir(target, dataDir)).toBe(true);
    expect(await isInsideDataDir(join(root, "Data", "INNER", "x.md"), dataDir)).toBe(true);
    if (process.platform === "win32") {
      // Windows compares paths without regard to case (`path.win32.relative`): there the text
      // alone already puts it inside, before any folder is looked at.
      expect(relative(dataDir, target)).toBe(join("Not-Yet", "page.md"));
    } else {
      // What told them apart: the folders that exist on the way were looked at.
      expect(ci.statCalls).toContain(join(root, "DATA"));
    }

    await expect(
      writeExportFile(target, "CanaryCaseFoldedNarwhal", { dataDir }),
    ).rejects.toBeInstanceOf(ExportTargetRefusedError);
    ci.root = "";
    // Nothing was made: no "DATA" beside the data folder (which a case-insensitive file system
    // would also find by that name), and nothing in it.
    expect(readdirSync(root)).toEqual(["data"]);
    expect(readdirSync(dataDir)).toEqual(["inner"]);

    // A folder beside it whose name only starts the same is not it.
    ci.root = root;
    await mkdir(join(root, "database"));
    expect(await isInsideDataDir(join(root, "DATABASE", "page.md"), dataDir)).toBe(false);
  });

  it("still refuses the link and `..` routes, the link followed before `..` is taken", async () => {
    const { root, dataDir } = await rig();
    await mkdir(join(root, "far"));
    await mkdir(join(root, "deep"));
    await symlink(join(root, "far"), join(root, "deep", "hop"));
    await symlink(join(dataDir, "inner"), join(root, "looks-outside"));

    for (const target of [
      join(dataDir, "page.md"),
      join(root, "elsewhere", "..", "data", "new", "page.md"),
      join(root, "looks-outside", "new", "page.md"),
      `${join(root, "deep", "hop")}/../data/page.md`,
      `${join(root, "deep", "hop")}/../data/not-yet/deeper/page.md`,
      `${join(root, "deep", "not-yet")}/../hop/../data/page.md`,
    ]) {
      expect(await isInsideDataDir(target, dataDir), target).toBe(true);
    }
    for (const target of [
      join(root, "deep", "page.md"),
      join(root, "far", "page.md"),
      `${join(root, "deep", "hop")}/page.md`,
      join(root, "data-not", "page.md"),
    ]) {
      expect(await isInsideDataDir(target, dataDir), target).toBe(false);
    }

    // The writer is given the path as typed, and the system takes the link before the `..`.
    for (const target of [
      `${join(root, "deep", "hop")}/../data/page.md`,
      `${join(root, "deep", "hop")}/../data/not-yet/page.md`,
    ]) {
      await expect(
        writeExportFile(target, "CanaryClimbingKinkajou", { dataDir }),
        target,
      ).rejects.toBeInstanceOf(ExportTargetRefusedError);
    }
    expect(readdirSync(dataDir)).toEqual(["inner"]);
    expect(existsSync(join(root, "deep", "data"))).toBe(false);
  });
});
