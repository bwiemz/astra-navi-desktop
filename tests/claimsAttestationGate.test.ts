import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ALLOWED_ATTESTATION_TIERS,
  buildClaimsAttestations,
  verifyClaimsAttestations,
} from "../scripts/update-claims-attestations.mjs";
import { verifyReleaseReadiness } from "../scripts/verify-release-readiness.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Phase v5.0 4-Tier Signed CLAIMS.md Attestation & stale_attestation Gate", () => {
  it("verifies live docs/claims-attestations.json is 100% fresh across all 4 tiers", async () => {
    const report = await verifyClaimsAttestations({ rootDir: REPO_ROOT });
    expect(report.skipped).toBe(false);
    expect(report.ok, report.detail).toBe(true);
    expect(report.checkedClaims).toBeGreaterThanOrEqual(131);
    expect(report.checkedFiles).toBeGreaterThan(200);
    expect(report.findings).toEqual([]);

    const built = await buildClaimsAttestations({ rootDir: REPO_ROOT });
    expect(built.totalClaims).toBe(report.checkedClaims);
    for (const entry of Object.values(built.document.claims)) {
      expect(ALLOWED_ATTESTATION_TIERS).toContain(entry.tier);
      expect(entry.attestedCommit).toMatch(/^[a-f0-9]{40}$/);
      expect(entry.attestationDigest).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it("emits structured stale_attestation findings when a cited source file or CLAIMS row changes, and refreshes cleanly", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-claims-attest-"));
    tempDirs.push(root);
    await mkdir(join(root, "docs"), { recursive: true });
    await mkdir(join(root, "src", "core"), { recursive: true });
    await mkdir(join(root, "tests"), { recursive: true });

    await writeFile(join(root, "src", "core", "sample.ts"), "export const v = 1;\n", "utf8");
    await writeFile(join(root, "tests", "sample.test.ts"), 'it("works", () => {});\n', "utf8");
    await writeFile(
      join(root, "docs", "CLAIMS.md"),
      [
        "# Claims Ledger",
        "| Claim ID | Source | Claim Summary | Code Location(s) | Proving Test(s) | Status |",
        "| --- | --- | --- | --- | --- | --- |",
        '| CLM-01 | `src/core/sample.ts` | Sample claim | `src/core/sample.ts` (`v`) | `tests/sample.test.ts` :: "works" | verified |',
        "",
      ].join("\n"),
      "utf8",
    );

    // 1. Missing attestation file fails closed with stale_attestation
    const missing = await verifyClaimsAttestations({ rootDir: root });
    expect(missing.ok).toBe(false);
    expect(missing.findings[0]?.code).toBe("stale_attestation");

    // 2. Building attestation makes verification pass with 0 findings
    const built = await buildClaimsAttestations({
      rootDir: root,
      attestedCommit: "a".repeat(40),
      attestedAt: "2026-12-16T00:00:00.000Z",
    });
    await writeFile(
      join(root, "docs", "claims-attestations.json"),
      `${JSON.stringify(built.document, null, 2)}\n`,
      "utf8",
    );
    const fresh = await verifyClaimsAttestations({ rootDir: root });
    expect(fresh.ok).toBe(true);
    expect(fresh.findings).toEqual([]);

    // 3. Mutating the cited source file emits a structured stale_attestation finding
    await writeFile(join(root, "src", "core", "sample.ts"), "export const v = 2;\n", "utf8");
    const stale = await verifyClaimsAttestations({ rootDir: root });
    expect(stale.ok).toBe(false);
    expect(stale.findings.length).toBe(1);
    expect(stale.findings[0]).toMatchObject({
      code: "stale_attestation",
      claimId: "CLM-01",
      filePath: "src/core/sample.ts",
    });
    expect(stale.findings[0]?.expectedSha256).not.toBe(stale.findings[0]?.actualSha256);

    // 4. verifyReleaseReadiness also surfaces stale_attestation gate failure
    const rr = await verifyReleaseReadiness({ rootDir: root });
    const staleGate = rr.checks.find((c) => c.id === "stale_attestation");
    expect(staleGate?.ok).toBe(false);

    // 5. Re-running buildClaimsAttestations refreshes hash and restores PASS
    const refreshed = await buildClaimsAttestations({
      rootDir: root,
      onlyClaims: ["CLM-01"],
      attestedCommit: "b".repeat(40),
      attestedAt: "2026-12-16T01:00:00.000Z",
    });
    await writeFile(
      join(root, "docs", "claims-attestations.json"),
      `${JSON.stringify(refreshed.document, null, 2)}\n`,
      "utf8",
    );
    const afterRefresh = await verifyClaimsAttestations({ rootDir: root });
    expect(afterRefresh.ok).toBe(true);
    expect(afterRefresh.findings).toEqual([]);
  });
});
