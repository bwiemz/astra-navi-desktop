import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  computeReachability,
  isTypeOnlyModule,
  listTsFiles,
  REPO_ROOT,
  valueImportCycles,
} from "./helpers/moduleGraph.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * No dead modules under `src/`.
 *
 * Every TypeScript module under `src/` must be reachable from a real production entrypoint:
 * the Electron main and CLI bundles and the five sandboxed preloads in `electron.vite.config.ts`,
 * the renderer pages' module scripts, the `astra` bin, and every `scripts/*` file that
 * `package.json` runs. Edges are static imports and re-exports, `import type`, dynamic
 * `import("...")`, `require("...")`, and Vite workers (`new URL("./x.ts", import.meta.url)`).
 * Tests are never entrypoints: a module only a test imports is dead code and fails here.
 *
 * There is deliberately no allowlist. When this fails, either wire the module into the product
 * (lazily, for anything heavy) or delete it together with its dead-only tests. 1.0.0-beta.1
 * removed fifteen such modules (duplicate face tracker, duplicate NMT subtitles and CAM++ speaker
 * matcher, superseded Kyutai/Qwen3 TTS managers, an unwired magnetic chat window, Steam Workshop,
 * self-distillation, telemetry, prewarm, a shared-attention strip, a mobile adapter that is now
 * the test stand-in `tests/helpers/mobileStandIn.ts`, and three re-export stubs).
 */

const report = computeReachability();

/** Size ceilings shared with tests/p3ArchitectureBoundaries.test.ts. */
const RUNTIME_MAX_LOC = 5_500;
const SETTINGS_IPC_MAX_LOC = 2_800;
const MAX_VALUE_IMPORT_SCCS = 0;

/** Heavy ML/native runtimes that may only ever be loaded lazily (`await import(...)`). */
const HEAVY_RUNTIMES = [
  "onnxruntime-node",
  "@huggingface/transformers",
  "kokoro-js",
  "node-llama-cpp",
  "sharp",
] as const;

function lineCount(rel: string): number {
  return readFileSync(join(REPO_ROOT, rel), "utf8").split("\n").length;
}

/** Top-level (non-type) static imports/re-exports/`require`s of a heavy runtime in one source file. */
function topLevelHeavyImports(rel: string): string[] {
  const abs = join(REPO_ROOT, rel);
  const sf = ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const heavy = (spec: string): boolean =>
    HEAVY_RUNTIMES.some((h) => spec === h || spec.startsWith(`${h}/`));
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      if (st.importClause?.isTypeOnly) continue;
      const nb = st.importClause?.namedBindings;
      if (
        st.importClause &&
        !st.importClause.name &&
        nb &&
        ts.isNamedImports(nb) &&
        nb.elements.length > 0 &&
        nb.elements.every((e) => e.isTypeOnly)
      ) {
        continue;
      }
      if (heavy(st.moduleSpecifier.text)) hits.push(st.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(st) &&
      st.moduleSpecifier &&
      ts.isStringLiteral(st.moduleSpecifier)
    ) {
      if (!st.isTypeOnly && heavy(st.moduleSpecifier.text)) hits.push(st.moduleSpecifier.text);
    }
  }
  return hits;
}

function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

describe("no unreferenced modules under src/", () => {
  it("walks from the real production entrypoints", () => {
    for (const entry of [
      "src/main/index.ts",
      "src/cli/index.ts",
      "src/preload/index.ts",
      "src/preload/settings.ts",
      "src/preload/workbench.ts",
      "src/preload/subtitles.ts",
      "src/preload/coach.ts",
      "src/renderer/src/main.ts",
      "src/renderer/src/settings.ts",
      "src/renderer/src/workbench/main.ts",
      "src/renderer/src/subtitles.ts",
      "src/renderer/src/coach.ts",
      "scripts/eval.ts",
      "scripts/package-release.ts",
    ]) {
      expect(report.entrypoints, `${entry} must be a production entrypoint`).toContain(entry);
    }
    // Every preload file is an entrypoint (a new preload must be added to electron.vite.config.ts).
    for (const preload of listTsFiles("src/preload")) {
      if (/^src\/preload\/[^/]+\.ts$/.test(preload)) expect(report.entrypoints).toContain(preload);
    }
    // Tests are never entrypoints.
    expect(report.entrypoints.filter((e) => e.startsWith("tests/"))).toEqual([]);
    expect(report.srcModules.length).toBeGreaterThan(400);
    expect(report.reachable.size).toBeGreaterThanOrEqual(report.srcModules.length);
  });

  it("reaches every TypeScript module under src/ (no allowlist)", () => {
    expect(
      report.unreachable,
      "these src/ modules are imported by nothing in production: wire them in (lazily for heavy code) or delete them with their dead-only tests",
    ).toEqual([]);
  });

  it(
    "only reaches pure type modules through `import type` edges",
    () => {
      const runtimeCodeBehindTypeEdges = report.typeOnlyReachable.filter(
        (m) => !isTypeOnlyModule(m),
      );
      expect(
        runtimeCodeBehindTypeEdges,
        "these modules carry runtime code yet production only imports their types: the code is dead",
      ).toEqual([]);
    },
    testLimit(30_000),
  );

  it("keeps the deleted duplicates and orphans deleted", () => {
    for (const gone of [
      "src/renderer/src/faceTracker.ts",
      "src/core/voice/liveSubtitlesNmt.ts",
      "src/core/voice/camppSpeakerMatcher.ts",
      "src/core/voice/kyutaiPocketTts.ts",
      "src/core/voice/qwen3TtsManager.ts",
      "src/core/prewarm.ts",
      "src/core/telemetry.ts",
      "src/renderer/src/sharedAttentionStrip.ts",
      "src/main/magneticChatWindow.ts",
      "src/main/autoUpdater.ts",
      "src/main/xdgPortal.ts",
      "src/core/connectors/index.ts",
      "src/core/workshop.ts",
      "src/core/distill.ts",
      "src/core/platform/mobile.ts",
    ]) {
      expect(existsSync(join(REPO_ROOT, gone)), `${gone} was removed as dead code`).toBe(false);
    }
    // The canonical modules they duplicated are wired and keep their safety contracts.
    expect(report.valueReachable.has("src/renderer/src/webcamFaceWorker.ts")).toBe(true);
    expect(report.valueReachable.has("src/main/liveSubtitles.ts")).toBe(true);
    expect(report.valueReachable.has("src/core/household.ts")).toBe(true);
    expect(report.valueReachable.has("src/shared/magneticChatSnap.ts")).toBe(true);
    const household = readFileSync(join(REPO_ROOT, "src/core/household.ts"), "utf8");
    expect(household).toContain("readonly authEligible: false;");
    expect(household).not.toMatch(/authEligible:\s*true/);
  });
});

describe("architecture ceilings checked alongside the module graph", () => {
  it("keeps runtime.ts and settingsIpc.ts under their size ceilings", () => {
    expect(lineCount("src/daemon/runtime.ts")).toBeLessThanOrEqual(RUNTIME_MAX_LOC);
    expect(lineCount("src/main/settingsIpc.ts")).toBeLessThanOrEqual(SETTINGS_IPC_MAX_LOC);
  });

  it(
    "has zero value-import cycles across src/core, src/daemon, src/main, and src/shared",
    () => {
      const backend = report.srcModules.filter((m) => /^src\/(core|daemon|main|shared)\//.test(m));
      const sccs = valueImportCycles(backend);
      expect(sccs, "value-import cycles found").toEqual([]);
      expect(sccs.length).toBe(MAX_VALUE_IMPORT_SCCS);
    },
    testLimit(30_000),
  );

  it(
    "never statically imports ML runtimes or sharp at the top level of src/",
    () => {
      const offenders = report.srcModules.flatMap((m) =>
        topLevelHeavyImports(m).map((spec) => `${m} -> ${spec}`),
      );
      expect(offenders, "load these lazily with await import(...)").toEqual([]);
    },
    testLimit(30_000),
  );

  const outDir = join(REPO_ROOT, "out");
  // Skipped without a build: on a developer's machine, and in release.yml, whose package-linux
  // runs `npm run check` before `npm run build`. ci.yml's unit job builds first and says so with
  // ASTRA_TEST_REQUIRE_BUILD_OUTPUT=1; there a missing out/ means the steps run in the wrong
  // order, so it fails instead of skipping. That is where this is enforced: a release is tagged
  // on a main commit whose ci.yml run already checked that commit's build. "CI on Linux" alone
  // is not the signal: it failed every Linux release job (v1.0.0-beta.2).
  const buildOutputRequired = process.env["ASTRA_TEST_REQUIRE_BUILD_OUTPUT"] === "1";
  it.skipIf(!existsSync(join(outDir, "main")) && !buildOutputRequired)(
    "build output: 0 preload chunks and 0 top-level static ML/sharp imports in out/main and out/chunks (skipped: no out/ build; run `npm run build` first)",
    () => {
      expect(
        existsSync(join(outDir, "main")),
        "no out/ build, but ASTRA_TEST_REQUIRE_BUILD_OUTPUT=1 says `npm run build` ran before the tests",
      ).toBe(true);
      expect(existsSync(join(outDir, "preload", "chunks"))).toBe(false);
      const heavyStatic = new RegExp(
        String.raw`^(?:import\s[^;]*?\bfrom\s*|import\s*|export\s[^;]*?\bfrom\s*)["'](?:${HEAVY_RUNTIMES.map((h) => h.replace(/[/.]/g, "\\$&")).join("|")})(?:/[^"']*)?["']`,
        "m",
      );
      const heavyRequire = new RegExp(
        String.raw`^(?:const|let|var)\s[^;]*=\s*require\(\s*["'](?:${HEAVY_RUNTIMES.map((h) => h.replace(/[/.]/g, "\\$&")).join("|")})(?:/[^"']*)?["']\s*\)`,
        "m",
      );
      const bundles = [
        ...listFilesRecursive(join(outDir, "main")),
        ...listFilesRecursive(join(outDir, "chunks")),
      ].filter((f) => /\.(c|m)?js$/.test(f));
      expect(bundles.length).toBeGreaterThan(0);
      const offenders = bundles.filter((f) => {
        const code = readFileSync(f, "utf8");
        return heavyStatic.test(code) || heavyRequire.test(code);
      });
      expect(offenders).toEqual([]);
    },
  );

  // Without the flag the check above skips in CI too, so losing it (or the build before the
  // tests) would turn the check off silently. This pins both in ci.yml's Linux unit job.
  it("ci.yml's verify-linux-unit builds before its tests and asks for the build-output check", () => {
    const ci = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
    const jobStart = ci.indexOf("\n  verify-linux-unit:\n");
    expect(jobStart, "ci.yml has no verify-linux-unit job").toBeGreaterThan(-1);
    const nextJob = ci.slice(jobStart + 1).search(/\n {2}[\w-]+:\n/);
    const job = nextJob === -1 ? ci.slice(jobStart) : ci.slice(jobStart, jobStart + 1 + nextJob);
    const build = job.indexOf("- run: npm run build\n");
    const tests = job.indexOf("run: npm run test:offline -- unit");
    expect(build, "verify-linux-unit no longer runs `npm run build`").toBeGreaterThan(-1);
    expect(tests, "verify-linux-unit no longer runs the unit suite").toBeGreaterThan(-1);
    expect(build, "`npm run build` must come before the unit suite").toBeLessThan(tests);
    const testStep = job.slice(job.lastIndexOf("\n      - ", tests), tests);
    expect(testStep).toMatch(/\n {10}ASTRA_TEST_REQUIRE_BUILD_OUTPUT: "1"\n/);
  });
});
