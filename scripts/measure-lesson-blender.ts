/**
 * Measurement for the practice-lessons file check, against a real Blender (CPU only, no GUI,
 * no render). Blender writes hero.fbx into one throwaway folder; the check must pass on it.
 * A second export goes to another folder; the check on the first folder with a later start
 * time must fail. Every folder is made under the OS temp dir and removed in a `finally`.
 *
 *   node scripts/measure-lesson-blender.ts
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkOutcome, type OutcomeVerdict } from "../src/core/lessonOutcome.ts";
import { lessonOutcomeDeps } from "../src/daemon/handlers/lessonsHandlers.ts";

process.env["ASTRA_NAVI_NO_OS_KEYRING"] = "1";
process.env["ASTRA_NAVI_NO_CODE_FIXES"] = "1";

const FILE_NAME = "hero.fbx";

function exportCube(folder: string): void {
  const target = join(folder, FILE_NAME);
  const code = [
    "import bpy",
    "bpy.ops.object.select_all(action='DESELECT')",
    "bpy.data.objects['Cube'].select_set(True)",
    `bpy.ops.export_scene.fbx(filepath=${JSON.stringify(target)}, use_selection=True)`,
  ].join("\n");
  const result = spawnSync(
    "blender",
    ["--background", "--factory-startup", "--python-expr", code],
    { env: process.env, encoding: "utf8", timeout: 120_000 },
  );
  if (result.status !== 0) {
    throw new Error(`blender exited ${String(result.status)}: ${result.stderr || result.stdout}`);
  }
}

function describe(verdict: OutcomeVerdict): string {
  return verdict.kind === "passed" ? `passed ${verdict.fileName}` : verdict.kind;
}

async function main(): Promise<void> {
  const made: string[] = [];
  try {
    const dataDir = await mkdtemp(join(tmpdir(), "lesson-measure-data-"));
    made.push(dataDir);
    const firstFolder = await mkdtemp(join(tmpdir(), "lesson-measure-a-"));
    made.push(firstFolder);
    const otherFolder = await mkdtemp(join(tmpdir(), "lesson-measure-b-"));
    made.push(otherFolder);

    const deps = lessonOutcomeDeps(dataDir, () => null);
    const startedAt = Date.now();
    exportCube(firstFolder);
    const outcome = { kind: "file" as const, folder: firstFolder, pattern: "*.fbx" };
    console.log(describe(await checkOutcome(outcome, startedAt, deps)));

    // The export goes to another folder; the practice started after the first file was written.
    const laterStart = Date.now() + 10_000;
    exportCube(otherFolder);
    console.log(describe(await checkOutcome(outcome, laterStart, deps)));
  } finally {
    await Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true })));
  }
}

await main();
