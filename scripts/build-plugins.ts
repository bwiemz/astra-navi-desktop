#!/usr/bin/env node
/**
 * Deterministic bundler for Astra Navi Desktop bundled plugins (`F16a`).
 *
 * Bundles each `plugins/<id>/index.ts` into a self-contained ESM `plugins/<id>/index.mjs`
 * with zero `../../src` or relative runtime imports (only `node:*` built-ins allowed),
 * and updates `plugins/<id>/manifest.json` (`entry: "index.mjs"`, `defaultEnabled: false`,
 * `sha256` of the built `index.mjs`).
 *
 * Usage:
 *   node scripts/build-plugins.ts
 *   node scripts/build-plugins.ts --check
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { rolldown } from "rolldown";

const ROOT = resolve(import.meta.dirname, "..");
const PLUGINS_DIR = join(ROOT, "plugins");
const CHECK_ONLY = process.argv.includes("--check");

const IMPORT_RE =
  /(?:import\s+(?:[^"'`]+?\s+from\s+)?|export\s+(?:[^"'`]+?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;
const SOURCE_SRC_IMPORT_RE =
  /(?:from\s+["'](?:\.\.\/)+src\/|require\(\s*["'](?:\.\.\/)+src\/|import\(\s*["'](?:\.\.\/)+src\/)/;

async function assertNoSrcImportsInPluginSource(dir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await assertNoSrcImportsInPluginSource(full);
    } else if (/\.(?:ts|js|mjs|cjs)$/.test(entry.name)) {
      const src = await readFile(full, "utf8");
      if (SOURCE_SRC_IMPORT_RE.test(src)) {
        throw new Error(`Plugin source ${full} must not import from ../../src/.`);
      }
    }
  }
}

export function findForbiddenPluginImports(bundleSource: string): string[] {
  const bad: string[] = [];
  for (const match of bundleSource.matchAll(IMPORT_RE)) {
    const specifier = match[1];
    if (!specifier) continue;
    if (!specifier.startsWith("node:")) {
      bad.push(specifier);
    }
  }
  return bad;
}

export async function listBundledPluginDirs(pluginsRoot = PLUGINS_DIR): Promise<string[]> {
  const entries = await readdir(pluginsRoot, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && existsSync(join(pluginsRoot, entry.name, "manifest.json")))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

async function bundlePlugin(pluginDir: string): Promise<{ entryBytes: Buffer; code: string }> {
  const inputPath = join(pluginDir, "index.ts");
  const bundle = await rolldown({
    input: inputPath,
    platform: "node",
    external: [/^node:/],
  });
  try {
    const generated = await bundle.generate({
      format: "esm",
      codeSplitting: false,
      entryFileNames: "index.mjs",
      sourcemap: false,
    });
    const chunks = generated.output.filter((o) => o.type === "chunk");
    if (chunks.length !== 1 || !chunks[0]) {
      throw new Error(`Expected single chunk output for ${inputPath}, got ${chunks.length}.`);
    }
    const code = chunks[0].code;
    const badImports = findForbiddenPluginImports(code);
    if (badImports.length > 0) {
      throw new Error(
        `Built plugin ${inputPath} contains non-builtin runtime imports: ${badImports.join(", ")}`,
      );
    }
    if (/\.\.\/\.\.\/src\b/.test(code)) {
      throw new Error(`Built plugin ${inputPath} still references ../../src.`);
    }
    if (!/\bexecute\b/.test(code)) {
      throw new Error(`Built plugin ${inputPath} does not export execute.`);
    }
    return { entryBytes: Buffer.from(code, "utf8"), code };
  } finally {
    await bundle.close();
  }
}

export async function buildAllPlugins(options: { checkOnly?: boolean; pluginsRoot?: string } = {}): Promise<void> {
  const checkOnly = options.checkOnly ?? false;
  const pluginsRoot = options.pluginsRoot ?? PLUGINS_DIR;
  const pluginIds = await listBundledPluginDirs(pluginsRoot);
  if (pluginIds.length === 0) {
    throw new Error(`No plugins found in ${pluginsRoot}`);
  }

  for (const id of pluginIds) {
    const pluginDir = join(pluginsRoot, id);
    const manifestPath = join(pluginDir, "manifest.json");
    const entryOutPath = join(pluginDir, "index.mjs");

    await assertNoSrcImportsInPluginSource(pluginDir);

    const { entryBytes } = await bundlePlugin(pluginDir);
    const expectedSha = createHash("sha256").update(entryBytes).digest("hex");

    const manifestRaw = await readFile(manifestPath, "utf8");
    const manifestJson = JSON.parse(manifestRaw) as Record<string, unknown>;

    if (checkOnly) {
      if (!existsSync(entryOutPath)) {
        throw new Error(`Missing built plugin entrypoint: ${entryOutPath}`);
      }
      const diskBytes = await readFile(entryOutPath);
      const diskCode = diskBytes.toString("utf8");
      const badImports = findForbiddenPluginImports(diskCode);
      if (badImports.length > 0) {
        throw new Error(`Built plugin ${entryOutPath} contains forbidden imports: ${badImports.join(", ")}`);
      }
      const diskSha = createHash("sha256").update(diskBytes).digest("hex");
      if (manifestJson["entry"] !== "index.mjs") {
        throw new Error(`${manifestPath}: expected entry "index.mjs", got ${String(manifestJson["entry"])}`);
      }
      if (manifestJson["defaultEnabled"] !== false) {
        throw new Error(`${manifestPath}: expected defaultEnabled false`);
      }
      if (manifestJson["sha256"] !== diskSha || diskSha !== expectedSha) {
        throw new Error(`${manifestPath}: sha256 mismatch with built index.mjs`);
      }
    } else {
      await writeFile(entryOutPath, entryBytes);
      manifestJson["defaultEnabled"] = false;
      manifestJson["entry"] = "index.mjs";
      manifestJson["sha256"] = expectedSha;
      await writeFile(manifestPath, `${JSON.stringify(manifestJson, null, 2)}\n`, "utf8");
      console.log(`Built plugins/${id}/index.mjs (${entryBytes.byteLength} bytes, sha256=${expectedSha.slice(0, 12)}…)`);
    }
  }
}

const isCli =
  typeof process.argv[1] === "string" && resolve(process.argv[1]) === resolve(import.meta.filename);
if (isCli) {
  await buildAllPlugins({ checkOnly: CHECK_ONLY });
}
