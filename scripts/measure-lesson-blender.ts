/**
 * Measurement for the practice-lessons file check, against a real Blender (CPU only, no GUI,
 * no render). Blender writes hero.fbx into one throwaway folder; the check must pass on it.
 * A second export goes to another folder; the check on the first folder with a later start
 * time must fail. Every folder is made under the OS temp dir and removed in a `finally`.
 *
 *   node scripts/measure-lesson-blender.ts
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkOutcome, type OutcomeVerdict } from "../src/core/lessonOutcome.ts";
import { lessonOutcomeDeps } from "../src/daemon/handlers/lessonsHandlers.ts";

process.env["ASTRA_NAVI_NO_OS_KEYRING"] = "1";
process.env["ASTRA_NAVI_NO_CODE_FIXES"] = "1";

const FILE_NAME = "hero.fbx";
const BLENDER_TIMEOUT_MS = 120_000;
const GRACE_MS = 2000; // the check accepts a file up to 2 s older than the practice start
const PAST_GRACE_MS = GRACE_MS + 500;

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
    ["--background", "--factory-startup", "--python-exit-code", "1", "--python-expr", code],
    { env: process.env, encoding: "utf8", timeout: BLENDER_TIMEOUT_MS },
  );
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error("blender not found on PATH");
    if (code === "ETIMEDOUT")
      throw new Error(`blender timed out after ${BLENDER_TIMEOUT_MS / 1000} s`);
    throw new Error(`blender could not run: ${result.error.message}`);
  }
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
    // A practice starts, then Blender writes the file: mtime >= startedAt, and the check's 2 s
    // grace covers the clock being a little off.
    const startedAt = Date.now();
    exportCube(firstFolder);
    const outcome = { kind: "file" as const, folder: firstFolder, pattern: "*.fbx" };
    console.log(describe(await checkOutcome(outcome, startedAt, deps)));

    // A second, real practice: it starts once the first file is older than the grace, and the
    // export goes to another folder. Both things are shown: an export elsewhere does not count,
    // and an older file already in the folder does not count.
    const written = (await stat(join(firstFolder, FILE_NAME))).mtimeMs;
    const wait = written + PAST_GRACE_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const secondStart = Date.now();
    exportCube(otherFolder);
    console.log(describe(await checkOutcome(outcome, secondStart, deps)));
  } finally {
    await Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true })));
  }
}

await main();
