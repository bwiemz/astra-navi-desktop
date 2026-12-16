import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { hostToolRequired } from "./helpers/hostTools.ts";
import { testLimit } from "./helpers/testLimit.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");
const Z3_SCRIPT = join(REPO_ROOT, "scripts", "verify-formal-policy-z3.py");

function resolveZ3Python(): string | null {
  const candidates = [
    process.env["ASTRA_Z3_PYTHON"],
    "python3",
    "python",
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);

  for (const py of candidates) {
    try {
      const out = execFileSync(py, ["-c", "import z3; print(z3.get_version_string())"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      }).trim();
      if (out.length > 0) return py;
    } catch {
      // Try next Python interpreter candidate.
    }
  }
  return null;
}

const z3Python = resolveZ3Python();
const requireZ3InCi = hostToolRequired() && process.platform === "linux";

describe("Phase v5.1 CI-Only Z3 SMT Cross-Check of formalPolicySeam.ts (Confinement + Bounded CTL)", () => {
  it("keeps Z3 strictly out of src/ runtime code and ships a syntactically valid CI verifier", () => {
    expect(existsSync(Z3_SCRIPT)).toBe(true);
    const formalSrc = readFileSync(join(REPO_ROOT, "src", "core", "formalPolicySeam.ts"), "utf8");
    expect(formalSrc).not.toMatch(/\bz3-solver\b|from\s+["']z3["']/i);
    expect(formalSrc).not.toMatch(/\bnuXmv\b|spawn.*nuxmv|exec.*nuxmv/i);
    const pkgSrc = readFileSync(join(REPO_ROOT, "package.json"), "utf8");
    expect(pkgSrc).not.toMatch(/"z3-solver"/);
    expect(pkgSrc).not.toMatch(/\bnuXmv\b/i);
  });

  it.skipIf(!z3Python && !requireZ3InCi)(
    "cross-checks BOTH checkMonotonicPolicyConfinement (>=300 pairs) AND bounded CTL DAG model checking (>=100 DAGs) against live Z3 SMT with 0 disagreements (mandatory on Linux CI)",
    async () => {
      expect(
        z3Python,
        "python3 with z3-solver/python3-z3 must be installed on Linux CI",
      ).toBeTruthy();
      const { stdout } = await execFileAsync(
        z3Python as string,
        [Z3_SCRIPT, "--random-count", "300", "--ctl-random-count", "95", "--seed", "20261216", "--json"],
        { cwd: REPO_ROOT, timeout: 120_000 },
      );
      const report = JSON.parse(stdout) as {
        ok: boolean;
        z3Version: string;
        totalPairs: number;
        agreements: number;
        disagreements: number;
        confinedPairs: number;
        unconfinedPairs: number;
        denominatorSummary: string;
        ctlTotalDags: number;
        ctlBoundaryDags: number;
        ctlRandomizedDags: number;
        ctlSafeDags: number;
        ctlUnsafeDags: number;
        ctlFormulaChecks: number;
        ctlAgreements: number;
        ctlDisagreements: number;
        ctlDenominatorSummary: string;
      };
      expect(report.ok).toBe(true);
      expect(report.totalPairs).toBeGreaterThanOrEqual(363);
      expect(report.agreements).toBe(report.totalPairs);
      expect(report.disagreements).toBe(0);
      expect(report.confinedPairs).toBeGreaterThan(50);
      expect(report.unconfinedPairs).toBeGreaterThan(50);
      expect(report.denominatorSummary).toBe(
        `0 of ${report.totalPairs} disagreements between Z3 SMT and formalPolicySeam.ts`,
      );
      expect(report.ctlTotalDags).toBeGreaterThanOrEqual(120);
      expect(report.ctlBoundaryDags).toBeGreaterThanOrEqual(25);
      expect(report.ctlAgreements).toBe(report.ctlTotalDags);
      expect(report.ctlDisagreements).toBe(0);
      expect(report.ctlSafeDags).toBeGreaterThan(20);
      expect(report.ctlUnsafeDags).toBeGreaterThan(20);
      expect(report.ctlFormulaChecks).toBeGreaterThanOrEqual(1_000);
      expect(report.ctlDenominatorSummary).toBe(
        `0 of ${report.ctlTotalDags} CTL DAG disagreements (${report.ctlFormulaChecks} formula checks) between Z3 SMT and formalPolicySeam.ts`,
      );
    },
    testLimit(120_000),
  );
});
