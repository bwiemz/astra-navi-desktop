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
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  auditOptInGroundingModelPins,
  auditOptInReflexModelPins,
  auditOptInVisualMemoryPins,
  auditOptInVoiceModelPins,
  auditRollingModelCatalog,
  auditSpeculativeDraftPins,
  auditV93SpatialAvatarSbom,
  V93_BANNED_SBOM_FILE_PATTERNS,
  V93_BANNED_SBOM_MANIFEST_PATTERNS,
  V93_SPATIAL_AVATAR_PINS,
} from "../src/core/catalogPinning.ts";
import {
  OPT_IN_NLI_HELPER_SPECS,
  OPT_IN_VISUAL_MEMORY_HELPER_SPECS,
} from "../src/core/helperModels.ts";
import {
  OPT_IN_GROUNDING_MODEL_PINS,
  OPT_IN_REFLEX_MODEL_PINS,
  OPT_IN_VOICE_MODEL_PINS,
} from "../src/core/hubModelPins.ts";
import { PINNED_SPECULATIVE_DRAFT_ASSETS, ROLLING_MODEL_CATALOG } from "../src/core/models.ts";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const SBOM_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "out",
  "dist",
  "target",
  "coverage",
  ".cache",
  ".turbo",
]);

const SBOM_MANIFEST_NAMES = new Set([
  "package.json",
  "Cargo.toml",
  "build.gradle.kts",
  "build.gradle",
  "pyproject.toml",
  "requirements.txt",
]);

/**
 * Walks `rootDir` to verify 0 banned v9.3 assets (`generic_model.pkl` / MPI `FLAME`, `HOV-SG`,
 * `MonoGS`, in-process `RTG-SLAM` `GPL-3.0`, `InsightFace`) exist as files or manifest dependencies.
 * @param {string} rootDir
 */
export function scanRepoForBannedV93Assets(rootDir) {
  /** @type {Array<{ presetId: string; code: "forbidden_identifier"; detail: string }>} */
  const violations = [];
  let scannedFiles = 0;
  let scannedManifests = 0;

  /** @param {string} dir */
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SBOM_IGNORED_DIRS.has(entry.name)) continue;
        walk(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      scannedFiles += 1;
      const fullPath = join(dir, entry.name);
      const rel = relative(rootDir, fullPath).split("\\").join("/");
      for (const { label, re } of V93_BANNED_SBOM_FILE_PATTERNS) {
        if (re.test(rel)) {
          violations.push({
            presetId: rel,
            code: "forbidden_identifier",
            detail: `Repository file "${rel}" matches hard-banned v9.3 asset "${label}".`,
          });
        }
      }
      if (SBOM_MANIFEST_NAMES.has(entry.name)) {
        scannedManifests += 1;
        try {
          const text = readFileSync(fullPath, "utf8");
          for (const { label, re } of V93_BANNED_SBOM_MANIFEST_PATTERNS) {
            if (re.test(text)) {
              violations.push({
                presetId: rel,
                code: "forbidden_identifier",
                detail: `Manifest "${rel}" references hard-banned v9.3 dependency "${label}".`,
              });
            }
          }
        } catch {
          // Ignore unreadable manifest
        }
      }
    }
  };

  walk(rootDir);
  return {
    ok: violations.length === 0,
    scannedFiles,
    scannedManifests,
    violations,
  };
}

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
  let speculativeDraftPins = PINNED_SPECULATIVE_DRAFT_ASSETS;
  let optInVoicePins = Object.values(OPT_IN_VOICE_MODEL_PINS);
  let optInGroundingPins = Object.values(OPT_IN_GROUNDING_MODEL_PINS);
  let optInReflexPins = Object.values(OPT_IN_REFLEX_MODEL_PINS);
  let optInVisualPins = Object.values(OPT_IN_VISUAL_MEMORY_HELPER_SPECS);
  let optInNliPins = Object.values(OPT_IN_NLI_HELPER_SPECS).map((spec) => ({
    key: spec.key,
    name: spec.name,
    repo: spec.repo,
    upstreamBaseRepo: spec.repo,
    upstreamBaseRevision: spec.revision,
    revision: spec.revision,
    spdxLicense: spec.spdxLicense,
    optInByo: false,
    recommended: true,
    defaultEnabled: false,
    onnxFile: spec.onnxFile,
  }));
  if (root !== DEFAULT_REPO_ROOT) {
    const mod = await import(`${pathToFileURL(modelsPath).href}?t=${Date.now()}`);
    catalog = Array.isArray(mod.ROLLING_MODEL_CATALOG) ? mod.ROLLING_MODEL_CATALOG : [];
    speculativeDraftPins = Array.isArray(mod.PINNED_SPECULATIVE_DRAFT_ASSETS)
      ? mod.PINNED_SPECULATIVE_DRAFT_ASSETS
      : [];
    const hubPinsPath = join(root, "src", "core", "hubModelPins.ts");
    if (existsSync(hubPinsPath)) {
      const hubMod = await import(`${pathToFileURL(hubPinsPath).href}?t=${Date.now()}`);
      optInVoicePins =
        hubMod.OPT_IN_VOICE_MODEL_PINS && typeof hubMod.OPT_IN_VOICE_MODEL_PINS === "object"
          ? Object.values(hubMod.OPT_IN_VOICE_MODEL_PINS)
          : [];
      optInGroundingPins =
        hubMod.OPT_IN_GROUNDING_MODEL_PINS &&
        typeof hubMod.OPT_IN_GROUNDING_MODEL_PINS === "object"
          ? Object.values(hubMod.OPT_IN_GROUNDING_MODEL_PINS)
          : [];
      optInReflexPins =
        hubMod.OPT_IN_REFLEX_MODEL_PINS &&
        typeof hubMod.OPT_IN_REFLEX_MODEL_PINS === "object"
          ? Object.values(hubMod.OPT_IN_REFLEX_MODEL_PINS)
          : [];
    } else {
      optInVoicePins = [];
      optInGroundingPins = [];
      optInReflexPins = [];
    }
    const helperModelsPath = join(root, "src", "core", "helperModels.ts");
    if (existsSync(helperModelsPath)) {
      const helperMod = await import(`${pathToFileURL(helperModelsPath).href}?t=${Date.now()}`);
      optInVisualPins =
        helperMod.OPT_IN_VISUAL_MEMORY_HELPER_SPECS &&
        typeof helperMod.OPT_IN_VISUAL_MEMORY_HELPER_SPECS === "object"
          ? Object.values(helperMod.OPT_IN_VISUAL_MEMORY_HELPER_SPECS)
          : [];
      optInNliPins =
        helperMod.OPT_IN_NLI_HELPER_SPECS &&
        typeof helperMod.OPT_IN_NLI_HELPER_SPECS === "object"
          ? Object.values(helperMod.OPT_IN_NLI_HELPER_SPECS).map((spec) => ({
              key: spec.key,
              name: spec.name,
              repo: spec.repo,
              upstreamBaseRepo: spec.repo,
              upstreamBaseRevision: spec.revision,
              revision: spec.revision,
              spdxLicense: spec.spdxLicense,
              optInByo: false,
              recommended: true,
              defaultEnabled: false,
              onnxFile: spec.onnxFile,
            }))
          : [];
    } else {
      optInVisualPins = [];
      optInNliPins = [];
    }
  }

  const report = auditRollingModelCatalog(catalog);
  const speculativeDraftReport =
    speculativeDraftPins.length > 0
      ? auditSpeculativeDraftPins(speculativeDraftPins)
      : { ok: true, checkedEntries: 0, pinnedCount: 0, violations: [] };
  const optInVoiceReport =
    optInVoicePins.length > 0
      ? auditOptInVoiceModelPins(optInVoicePins)
      : { ok: true, checkedEntries: 0, pinnedCount: 0, violations: [] };
  const optInVisualReport =
    optInVisualPins.length > 0
      ? auditOptInVisualMemoryPins(optInVisualPins)
      : { ok: true, checkedEntries: 0, pinnedCount: 0, violations: [] };
  const optInNliReport =
    optInNliPins.length > 0
      ? auditOptInVisualMemoryPins(optInNliPins)
      : { ok: true, checkedEntries: 0, pinnedCount: 0, violations: [] };
  const optInGroundingReport =
    optInGroundingPins.length > 0
      ? auditOptInGroundingModelPins(optInGroundingPins)
      : { ok: true, checkedEntries: 0, pinnedCount: 0, violations: [] };
  const optInReflexReport =
    optInReflexPins.length > 0
      ? auditOptInReflexModelPins(optInReflexPins)
      : { ok: true, checkedEntries: 0, pinnedCount: 0, violations: [] };
  const v93SpatialSbomReport = auditV93SpatialAvatarSbom(V93_SPATIAL_AVATAR_PINS);
  const v93RepoAssetScan = scanRepoForBannedV93Assets(root);
  const combinedViolations = [
    ...report.violations,
    ...speculativeDraftReport.violations,
    ...optInVoiceReport.violations,
    ...optInVisualReport.violations,
    ...optInNliReport.violations,
    ...optInGroundingReport.violations,
    ...optInReflexReport.violations,
    ...v93SpatialSbomReport.violations,
    ...v93RepoAssetScan.violations,
  ];
  const combinedOk =
    report.ok &&
    speculativeDraftReport.ok &&
    optInVoiceReport.ok &&
    optInVisualReport.ok &&
    optInNliReport.ok &&
    optInGroundingReport.ok &&
    optInReflexReport.ok &&
    v93SpatialSbomReport.ok &&
    v93RepoAssetScan.ok;
  return {
    ...report,
    ok: combinedOk,
    violations: combinedViolations,
    speculativeDraftAudit: speculativeDraftReport,
    optInVoiceAudit: optInVoiceReport,
    optInVisualAudit: optInVisualReport,
    optInNliAudit: optInNliReport,
    optInGroundingAudit: optInGroundingReport,
    optInReflexAudit: optInReflexReport,
    v93SpatialSbomAudit: v93SpatialSbomReport,
    v93RepoAssetScan,
    skipped: false,
    detail: combinedOk
      ? `${report.pinnedCount}/${report.checkedEntries} ROLLING_MODEL_CATALOG entries + ${speculativeDraftReport.pinnedCount}/${speculativeDraftReport.checkedEntries} speculative draft pins + ${optInVoiceReport.pinnedCount}/${optInVoiceReport.checkedEntries} opt-in voice pins + ${optInVisualReport.pinnedCount}/${optInVisualReport.checkedEntries} opt-in visual/PII pins + ${optInNliReport.pinnedCount}/${optInNliReport.checkedEntries} opt-in NLI pins + ${optInGroundingReport.pinnedCount}/${optInGroundingReport.checkedEntries} opt-in grounding pins + ${optInReflexReport.pinnedCount}/${optInReflexReport.checkedEntries} opt-in reflex pins + ${v93SpatialSbomReport.pinnedCount}/${v93SpatialSbomReport.checkedEntries} v9.3 spatial/avatar SBOM pins verified (0 FLAME/HOV-SG/MonoGS/RTG-SLAM/InsightFace hits across ${v93RepoAssetScan.scannedFiles} files)`
      : combinedViolations.map((v) => `[${v.code}] ${v.detail}`).join("; "),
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
