import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_DEFAULT_SPDX_LICENSES,
  assertCatalogPinsValid,
  auditRollingModelCatalog,
  BLOCKED_SPDX_LICENSES,
  FORBIDDEN_CATALOG_IDENTIFIERS,
  validateCatalogEntryPin,
  type CatalogPinCandidate,
} from "../src/core/catalogPinning.ts";
import { auditModelCatalogPins, ROLLING_MODEL_CATALOG } from "../src/core/models.ts";
import { checkCatalogPins } from "../scripts/check-catalog-pins.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");

const VALID_SHA40 = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const VALID_SHA64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function makeCandidate(overrides: Partial<CatalogPinCandidate> = {}): CatalogPinCandidate {
  return {
    presetId: "sample-model",
    family: "Sample",
    recommended: false,
    upstreamRevision: VALID_SHA40,
    spdxLicense: "Apache-2.0",
    notes: "Clean Apache-2.0 test model.",
    model: {
      label: "Sample 8B",
      fileName: "Sample-8B-Q4_K_M.gguf",
      url: `https://huggingface.co/org/Sample-8B-GGUF/resolve/${VALID_SHA40}/Sample-8B-Q4_K_M.gguf`,
      sha256: VALID_SHA64,
    },
    ...overrides,
  };
}

describe("Phase v5.0 Catalog Revision-SHA & SPDX License Pinning", () => {
  it("verifies 100% of ROLLING_MODEL_CATALOG entries are pinned to 40-hex commits and allowed SPDX licenses via API and CLI", async () => {
    const report = auditModelCatalogPins();
    expect(report.ok, JSON.stringify(report.violations, null, 2)).toBe(true);
    expect(report.checkedEntries).toBe(ROLLING_MODEL_CATALOG.length);
    expect(report.pinnedCount).toBe(ROLLING_MODEL_CATALOG.length);
    expect(report.violations).toEqual([]);
    expect(() => assertCatalogPinsValid(ROLLING_MODEL_CATALOG)).not.toThrow();

    // Every default entry must be Apache-2.0, MIT, or BSD-3-Clause
    for (const entry of ROLLING_MODEL_CATALOG) {
      if (!entry.optInByo) {
        expect(ALLOWED_DEFAULT_SPDX_LICENSES).toContain(entry.spdxLicense);
      }
    }

    const helperReport = await checkCatalogPins({ rootDir: REPO_ROOT });
    expect(helperReport.ok).toBe(true);
    expect(helperReport.pinnedCount).toBe(ROLLING_MODEL_CATALOG.length);

    const { stdout } = await execFileAsync(process.execPath, [
      join(REPO_ROOT, "scripts", "check-catalog-pins.mjs"),
      "--json",
    ]);
    const cliReport = JSON.parse(stdout) as { ok: boolean; pinnedCount: number; checkedEntries: number };
    expect(cliReport.ok).toBe(true);
    expect(cliReport.pinnedCount).toBe(ROLLING_MODEL_CATALOG.length);
  });

  it("permits NVIDIA-Open-Model-License strictly as opt-in BYO and rejects it for default or recommended entries", () => {
    const optInByo = makeCandidate({
      presetId: "nemotron-byo",
      spdxLicense: "NVIDIA-Open-Model-License",
      optInByo: true,
      recommended: false,
    });
    expect(validateCatalogEntryPin(optInByo)).toEqual([]);

    const defaultNvidia = makeCandidate({
      presetId: "nemotron-default",
      spdxLicense: "NVIDIA-Open-Model-License",
      optInByo: false,
      recommended: false,
    });
    expect(validateCatalogEntryPin(defaultNvidia).map((v) => v.code)).toContain(
      "byo_license_not_opt_in",
    );

    const recommendedNvidia = makeCandidate({
      presetId: "nemotron-rec",
      spdxLicense: "NVIDIA-Open-Model-License",
      optInByo: true,
      recommended: true,
    });
    expect(validateCatalogEntryPin(recommendedNvidia).map((v) => v.code)).toContain(
      "byo_license_not_opt_in",
    );
  });

  it("hard-blocks all forbidden SPDX licenses, mutable refs, mismatched SHAs, and forbidden identifiers", () => {
    for (const blockedLicense of BLOCKED_SPDX_LICENSES) {
      const bad = makeCandidate({ presetId: "bad-lic", spdxLicense: blockedLicense });
      const res = auditRollingModelCatalog([bad]);
      expect(res.ok, `Expected blocked license ${blockedLicense} to fail`).toBe(false);
      expect(res.violations.some((v) => v.code === "blocked_license")).toBe(true);
    }

    for (const forbiddenId of FORBIDDEN_CATALOG_IDENTIFIERS) {
      const bad = makeCandidate({
        presetId: "forbidden-model",
        family: forbiddenId,
        notes: `Candidate referencing ${forbiddenId}`,
      });
      const res = auditRollingModelCatalog([bad]);
      expect(res.ok, `Expected forbidden identifier ${forbiddenId} to fail`).toBe(false);
      expect(res.violations.some((v) => v.code === "forbidden_identifier")).toBe(true);
    }

    // Mutable branch ref `main` rejected
    const mutableUrl = makeCandidate({
      model: {
        label: "Mutable",
        fileName: "M.gguf",
        url: "https://huggingface.co/org/M-GGUF/resolve/main/M.gguf",
        sha256: VALID_SHA64,
      },
    });
    expect(validateCatalogEntryPin(mutableUrl).map((v) => v.code)).toContain("url_not_commit_pinned");

    // Mismatched upstreamRevision vs model.url commit rejected
    const mismatchedRev = makeCandidate({
      upstreamRevision: "ffffffffffffffffffffffffffffffffffffffff",
    });
    expect(validateCatalogEntryPin(mismatchedRev).map((v) => v.code)).toContain(
      "revision_url_mismatch",
    );

    // Regression: standalone Llama (without "Meta" prefix), LFM2_5, CC_BY_NC_SA, and GUAVA in mmproj
    const standaloneLlama = makeCandidate({
      presetId: "llama-3.3-70b",
      family: "Llama-3.3",
      model: {
        label: "Llama 3.3 70B",
        fileName: "Llama-3.3-70B-Q4_K_M.gguf",
        url: `https://huggingface.co/org/Llama-3.3-GGUF/resolve/${VALID_SHA40}/Llama-3.3-70B-Q4_K_M.gguf`,
        sha256: VALID_SHA64,
      },
    });
    expect(validateCatalogEntryPin(standaloneLlama).map((v) => v.code)).toContain(
      "forbidden_identifier",
    );

    const lfmUnderscore = makeCandidate({
      presetId: "lfm2-5",
      family: "LFM2_5",
      model: {
        label: "LFM2_5-2.6B",
        fileName: "LFM2_5-2.6B-Q4_K_M.gguf",
        url: `https://huggingface.co/org/LFM2_5/resolve/${VALID_SHA40}/LFM2_5-2.6B-Q4_K_M.gguf`,
        sha256: VALID_SHA64,
      },
    });
    expect(validateCatalogEntryPin(lfmUnderscore).map((v) => v.code)).toContain(
      "forbidden_identifier",
    );

    const ccUnderscore = makeCandidate({
      presetId: "cc-underscore",
      notes: "Licensed under CC_BY_NC_SA 4.0",
    });
    expect(validateCatalogEntryPin(ccUnderscore).map((v) => v.code)).toContain("blocked_license");

    const guavaMmproj = makeCandidate({
      presetId: "clean-base-guava-mmproj",
      model: {
        label: "Clean 8B",
        fileName: "Clean-8B-Q4_K_M.gguf",
        url: `https://huggingface.co/org/Clean-8B/resolve/${VALID_SHA40}/Clean-8B-Q4_K_M.gguf`,
        sha256: VALID_SHA64,
        mmproj: {
          fileName: "GUAVA-mmproj-F16.gguf",
          url: `https://huggingface.co/org/Clean-8B/resolve/${VALID_SHA40}/GUAVA-mmproj-F16.gguf`,
          sha256: VALID_SHA64,
        },
      },
    });
    expect(validateCatalogEntryPin(guavaMmproj).map((v) => v.code)).toContain(
      "forbidden_identifier",
    );
  });
});
