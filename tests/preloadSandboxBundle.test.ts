import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveConfig } from "electron-vite";
import { build as viteBuild } from "vite";
import { describe, expect, it } from "vitest";

/**
 * Permanent P0 guard for Electron `sandbox: true` preload scripts:
 *
 * Sandboxed Electron preloads run without a Node filesystem module loader, so any
 * CommonJS `require("./chunks/...")` or `require("../...")` emitted by Vite/Rolldown
 * crashes preload execution on boot (leaving `window.aichan` / `window.aichanSettings`
 * undefined and rendering a blank stage).
 */

const ROOT = resolve(import.meta.dirname, "..");
const PRELOAD_SRC_DIR = join(ROOT, "src", "preload");
const PRELOAD_OUT_DIR = join(ROOT, "out", "preload");
const EXPECTED_ENTRIES = ["coach.cjs", "index.cjs", "settings.cjs", "subtitles.cjs", "workbench.cjs"];

async function assertSelfContainedPreloadDir(outDir: string, label: string): Promise<void> {
  expect(existsSync(outDir), `${label} directory must exist`).toBe(true);
  expect(
    existsSync(join(outDir, "chunks")),
    `${label}/chunks/ MUST NOT exist (sandboxed preloads cannot load relative chunks)`,
  ).toBe(false);

  const entries = (await readdir(outDir)).sort();
  expect(entries).toEqual(EXPECTED_ENTRIES);

  for (const entry of EXPECTED_ENTRIES) {
    const code = await readFile(join(outDir, entry), "utf8");
    const relativeRequires = [...code.matchAll(/\brequire\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g)].map(
      (m) => m[1],
    );
    expect(
      relativeRequires,
      `${label}/${entry} contains relative require() which crashes Electron sandbox: true`,
    ).toEqual([]);
    expect(code).toContain('require("electron")');
  }
}

describe("Sandboxed Electron preload bundle purity (P0)", () => {
  it("keeps preload sources free of cross-entry runtime imports that trigger chunk splitting", async () => {
    for (const file of ["coach.ts", "index.ts", "settings.ts", "subtitles.ts"]) {
      const src = await readFile(join(PRELOAD_SRC_DIR, file), "utf8");
      const runtimeImports = [...src.matchAll(/^\s*import\s+(?!type\b)[^;]+from\s+["']([^"']+)["']/gm)]
        .map((m) => m[1] ?? "")
        .filter((spec) => spec !== "electron");
      expect(
        runtimeImports,
        `src/preload/${file} must not import runtime values from shared/core modules (use import type only)`,
      ).toEqual([]);
    }
  });

  it("emits self-contained out/preload/*.cjs entries with zero chunks/ directory and zero relative require()", async () => {
    // Always run the real electron.vite.config.ts preload build into an isolated temp dir so
    // `npm run check` verifies the actual bundled output even on a clean checkout before `npm run build`.
    const tempBaseDir = await mkdtemp(join(tmpdir(), "astranavi-preload-bundle-"));
    const buildRoot = join(tempBaseDir, "root");
    const tempOutDir = join(tempBaseDir, "out");
    try {
      await mkdir(buildRoot, { recursive: true });
      // Stop Vite's searchForPackageRoot/searchForWorkspaceRoot from walking above buildRoot into $HOME.
      await writeFile(join(buildRoot, "package.json"), "{}");
      await writeFile(join(buildRoot, "pnpm-workspace.yaml"), "");

      const resolved = await resolveConfig(
        { configFile: join(ROOT, "electron.vite.config.ts") },
        "build",
        "production",
      );
      const preloadCfg = resolved.config?.preload;
      expect(preloadCfg, "electron.vite.config.ts must define a preload build config").toBeDefined();
      await viteBuild({
        ...preloadCfg,
        root: buildRoot,
        configFile: false,
        logLevel: "silent",
        build: {
          ...preloadCfg?.build,
          outDir: tempOutDir,
          emptyOutDir: true,
        },
      });
      await assertSelfContainedPreloadDir(tempOutDir, "fresh preload build");
    } finally {
      await rm(tempBaseDir, { recursive: true, force: true });
    }

    // If `npm run build` has already produced `out/preload`, assert on-disk output is clean too
    // (catches stale `out/preload/chunks/` files left behind across incremental builds).
    if (existsSync(PRELOAD_OUT_DIR)) {
      await assertSelfContainedPreloadDir(PRELOAD_OUT_DIR, "out/preload");
    }
  });
});
