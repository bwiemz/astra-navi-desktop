import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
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
    expect(existsSync(PRELOAD_OUT_DIR), "out/preload directory must exist after build").toBe(true);
    expect(
      existsSync(join(PRELOAD_OUT_DIR, "chunks")),
      "out/preload/chunks/ MUST NOT exist (sandboxed preloads cannot load relative chunks)",
    ).toBe(false);

    const entries = (await readdir(PRELOAD_OUT_DIR)).sort();
    expect(entries).toEqual(EXPECTED_ENTRIES);

    for (const entry of EXPECTED_ENTRIES) {
      const code = await readFile(join(PRELOAD_OUT_DIR, entry), "utf8");
      const relativeRequires = [...code.matchAll(/\brequire\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g)].map(
        (m) => m[1],
      );
      expect(
        relativeRequires,
        `out/preload/${entry} contains relative require() which crashes Electron sandbox: true`,
      ).toEqual([]);
      expect(code).toContain('require("electron")');
    }
  });
});
