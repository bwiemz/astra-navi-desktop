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
import {
  auditOptInGroundingModelPins,
  auditOptInReflexModelPins,
  auditOptInVisualMemoryPins,
  auditOptInVoiceModelPins,
  auditRollingModelCatalog,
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
  const combinedViolations = [
    ...report.violations,
    ...optInVoiceReport.violations,
    ...optInVisualReport.violations,
    ...optInNliReport.violations,
    ...optInGroundingReport.violations,
    ...optInReflexReport.violations,
  ];
  const combinedOk =
    report.ok &&
    optInVoiceReport.ok &&
    optInVisualReport.ok &&
    optInNliReport.ok &&
    optInGroundingReport.ok &&
    optInReflexReport.ok;
  return {
    ...report,
    ok: combinedOk,
    violations: combinedViolations,
    optInVoiceAudit: optInVoiceReport,
    optInVisualAudit: optInVisualReport,
    optInNliAudit: optInNliReport,
    optInGroundingAudit: optInGroundingReport,
    optInReflexAudit: optInReflexReport,
    skipped: false,
    detail: combinedOk
      ? `${report.pinnedCount}/${report.checkedEntries} ROLLING_MODEL_CATALOG entries + ${optInVoiceReport.pinnedCount}/${optInVoiceReport.checkedEntries} opt-in voice pins + ${optInVisualReport.pinnedCount}/${optInVisualReport.checkedEntries} opt-in visual/PII pins + ${optInNliReport.pinnedCount}/${optInNliReport.checkedEntries} opt-in NLI pins + ${optInGroundingReport.pinnedCount}/${optInGroundingReport.checkedEntries} opt-in grounding pins + ${optInReflexReport.pinnedCount}/${optInReflexReport.checkedEntries} opt-in reflex pins verified against 40-hex SHAs & v7 SPDX ban list`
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
