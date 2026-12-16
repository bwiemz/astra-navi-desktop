#!/usr/bin/env node
/**
 * CI & Release-Readiness Gate: `ROLLING_MODEL_CATALOG` Upstream Revision-SHA + SPDX License Pinning.
 *
 * Verifies 100% of `ROLLING_MODEL_CATALOG` entries carry exact 40-hex commit SHAs matching
 * their Hugging Face resolve URLs, 64-hex LFS SHA-256 digests, and allowed SPDX licenses
 * (`Apache-2.0`, `MIT`, `BSD-3-Clause` for defaults; `NVIDIA-Open-Model-License` strictly opt-in BYO),
 * while rejecting hard-blocked licenses and forbidden identifiers.
 *
 * Usage:
 *   node scripts/check-catalog-pins.mjs
 *   node scripts/check-catalog-pins.mjs --json
 */
import console from "node:console";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { auditRollingModelCatalog } from "../src/core/catalogPinning.ts";
import { ROLLING_MODEL_CATALOG } from "../src/core/models.ts";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Checks catalog revision-SHA and SPDX license pins for `rootDir`.
 * @param {{ rootDir?: string }} [options]
 */
export async function checkCatalogPins(options = {}) {
  const root = resolve(options.rootDir ?? DEFAULT_REPO_ROOT);
  const modelsPath = join(root, "src", "core", "models.ts");
  if (!existsSync(modelsPath)) {
    return {
      ok: true,
      skipped: true,
      checkedEntries: 0,
      pinnedCount: 0,
      violations: [],
      detail: "Skipped: rootDir has no src/core/models.ts",
    };
  }

  let catalog = ROLLING_MODEL_CATALOG;
  if (root !== DEFAULT_REPO_ROOT) {
    const mod = await import(`${pathToFileURL(modelsPath).href}?t=${Date.now()}`);
    catalog = Array.isArray(mod.ROLLING_MODEL_CATALOG) ? mod.ROLLING_MODEL_CATALOG : [];
  }

  const report = auditRollingModelCatalog(catalog);
  return {
    ...report,
    skipped: false,
    detail: report.ok
      ? `${report.pinnedCount}/${report.checkedEntries} ROLLING_MODEL_CATALOG entries pinned to 40-hex upstreamRevision + allowed SPDX license`
      : report.violations.map((v) => `[${v.code}] ${v.detail}`).join("; "),
  };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const asJson = process.argv.includes("--json");
  const report = await checkCatalogPins();
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Catalog Pin & SPDX Check: ${report.ok ? "PASS" : "FAIL"} — ${report.detail}`);
    for (const v of report.violations) {
      console.error(`  - [${v.code}] ${v.detail}`);
    }
  }
  if (!report.ok) process.exitCode = 1;
}
