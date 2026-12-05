import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ExportTargetRefusedError,
  moveLegacyExports,
  writeExportFile,
} from "../src/core/exportFiles.ts";

/**
 * The one way a readable export is written (`src/core/exportFiles.ts`): never under the data
 * folder, however the path gets there, and the move of what an older version left there.
 * `tests/zpExportsOutsideDataDir.test.ts` shows the same through a running daemon.
 */

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Every entry under `dir` that is not a folder, as paths relative to it. */
async function filesUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (at: string): Promise<void> => {
    for (const entry of await readdir(at, { withFileTypes: true }).catch(() => [])) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) await walk(path);
      else found.push(relative(dir, path));
    }
  };
  await walk(dir);
  return found.sort();
}

describe("writeExportFile", () => {
  it("refuses a target under the data folder however the path gets there, and writes nothing", async () => {
    const root = await tempDir("astra-zp-exportfile-");
    const dataDir = join(root, "data");
    const outside = join(root, "outside");
    await mkdir(join(dataDir, "inner"), { recursive: true });
    await mkdir(outside);
    // A folder outside that is really a link into the data folder.
    await symlink(join(dataDir, "inner"), join(outside, "looks-outside"));

    const targets = [
      join(dataDir, "page.md"),
      join(dataDir, "new-folder", "deeper", "page.md"),
      join(outside, "..", "data", "page.md"),
      join(outside, "looks-outside", "page.md"),
      join(outside, "looks-outside", "new-folder", "page.md"),
    ];
    for (const target of targets) {
      await expect(
        writeExportFile(target, "CanaryExportText", { dataDir }),
        target,
      ).rejects.toBeInstanceOf(ExportTargetRefusedError);
    }
    expect(await filesUnder(dataDir)).toEqual([]);
    // Refused before any folder was made for it.
    expect(existsSync(join(dataDir, "new-folder"))).toBe(false);
    expect(existsSync(join(dataDir, "inner", "new-folder"))).toBe(false);
  });

  it("writes outside it for this user only, will not write through a link at the file's name, and keeps an existing file when asked to", async () => {
    const root = await tempDir("astra-zp-exportfile-");
    const dataDir = join(root, "data");
    await mkdir(dataDir);
    const target = join(root, "her-folder", "exports", "page.md");

    await writeExportFile(target, "first", { dataDir });
    expect(await readFile(target, "utf8")).toBe("first");
    if (process.platform !== "win32") {
      expect((await stat(target)).mode & 0o777).toBe(0o600);
      expect((await stat(join(root, "her-folder", "exports"))).mode & 0o077).toBe(0);
    }
    // Written again: replaced, not added to.
    await writeExportFile(target, "second", { dataDir });
    expect(await readFile(target, "utf8")).toBe("second");

    await expect(
      writeExportFile(target, "third", { dataDir, exclusive: true }),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(target, "utf8")).toBe("second");

    if (process.platform !== "win32") {
      // A link left at the file's name, pointing into the data folder: not written through.
      const sealed = join(dataDir, "sealed.bin");
      await writeFile(sealed, "sealed bytes");
      const linked = join(root, "her-folder", "exports", "linked.md");
      await symlink(sealed, linked);
      await expect(writeExportFile(linked, "CanaryExportText", { dataDir })).rejects.toThrow();
      expect(await readFile(sealed, "utf8")).toBe("sealed bytes");
    }
  });
});

describe("moveLegacyExports", () => {
  it("moves plain files only, never writes over one that is there, and leaves a link where it is", async () => {
    const root = await tempDir("astra-zp-exportmove-");
    const dataDir = join(root, "data");
    const exportsDir = join(root, "her-folder", "exports");
    await mkdir(join(dataDir, "support-bundles"), { recursive: true });
    await mkdir(join(exportsDir, "support-bundles"), { recursive: true });
    // Hers: known by the heading she wrote and the name she gave the bundle.
    const oldNotes = "# What Astra Navi has learned\n\nold notes\n";
    const bundle = "astra-navi-support-2026-11-02T10-00-00-000Z";
    await writeFile(join(dataDir, "what-she-has-learned.md"), oldNotes);
    await writeFile(join(dataDir, "support-bundles", `${bundle}.json`), "old bundle");
    // The same names are taken already in her exports folder.
    await writeFile(join(exportsDir, "what-she-has-learned.md"), "newer notes");
    await writeFile(join(exportsDir, "support-bundles", `${bundle}.json`), "newer bundle");
    // Not hers to move: a sealed file with a similar name, and a link among the bundles.
    await writeFile(join(dataDir, "her.db"), "sealed bytes");
    const elsewhere = join(root, "elsewhere.txt");
    await writeFile(elsewhere, "someone else's file");
    if (process.platform !== "win32") {
      await symlink(elsewhere, join(dataDir, "support-bundles", "link.json"));
    }

    const result = await moveLegacyExports(dataDir, exportsDir);

    expect(result.moved.sort()).toEqual([
      join("support-bundles", `${bundle}.from-data-folder.json`),
      "what-she-has-learned.from-data-folder.md",
    ]);
    expect(await readFile(join(exportsDir, "what-she-has-learned.md"), "utf8")).toBe("newer notes");
    expect(
      await readFile(join(exportsDir, "what-she-has-learned.from-data-folder.md"), "utf8"),
    ).toBe(oldNotes);
    expect(await readFile(join(exportsDir, "support-bundles", `${bundle}.json`), "utf8")).toBe(
      "newer bundle",
    );
    expect(
      await readFile(
        join(exportsDir, "support-bundles", `${bundle}.from-data-folder.json`),
        "utf8",
      ),
    ).toBe("old bundle");
    expect(await readFile(join(dataDir, "her.db"), "utf8")).toBe("sealed bytes");
    expect(await readFile(elsewhere, "utf8")).toBe("someone else's file");
    if (process.platform !== "win32") {
      expect(
        (await stat(join(exportsDir, "what-she-has-learned.from-data-folder.md"))).mode & 0o777,
      ).toBe(0o600);
      // The link is named as left, and its folder stays because it still holds it.
      expect(result.left).toEqual([{ path: "support-bundles/link.json", why: "link" }]);
      expect(await filesUnder(dataDir)).toEqual(["her.db", join("support-bundles", "link.json")]);
    } else {
      expect(await filesUnder(dataDir)).toEqual(["her.db"]);
    }

    // A second time there is nothing left to move.
    expect((await moveLegacyExports(dataDir, exportsDir)).moved).toEqual([]);
  });

  it("moves nothing when her exports folder is itself inside the data folder, and says so", async () => {
    const root = await tempDir("astra-zp-exportmove-");
    const dataDir = join(root, "data");
    const report = join("ai-reports", "ai-report-2026-11-01T10-00-00-000Z.json");
    await mkdir(join(dataDir, "ai-reports"), { recursive: true });
    await writeFile(join(dataDir, "self-check.md"), "# Astra Navi's self-check\n\nold page\n");
    await writeFile(join(dataDir, report), "old report");

    const result = await moveLegacyExports(dataDir, join(dataDir, "her-folder", "exports"));

    expect(result.moved).toEqual([]);
    expect(result.left.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "ai-reports/ai-report-2026-11-01T10-00-00-000Z.json", why: "no-place-outside" },
      { path: "self-check.md", why: "no-place-outside" },
    ]);
    expect(await filesUnder(dataDir)).toEqual([report, "self-check.md"]);
  });
});
