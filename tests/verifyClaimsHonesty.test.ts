import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUDITED_SIMULATOR_CORE_MODULES,
  extractDualHonestyFields,
  inspectModuleIoImports,
  isSimulatorOnlyCoreModule,
  parseClaimsTableRows,
  verifyBenchmarksSection34Split,
  verifyClaimsHonesty,
} from "../scripts/verify-claims-honesty.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");
const HONESTY_SCRIPT = join(REPO_ROOT, "scripts", "verify-claims-honesty.ts");

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const VALID_BENCHMARKS_SPLIT = `# Benchmarks

## 34. Verification Scorecard

### 34.1 Complete Integrated Roadmap \`v5.0\`–\`v5.4\` Verification Gauntlet

#### 34.1a Live Binary, GPU & Real-I/O Proofs

| # | Script / Gate | Phase | Verdict | Exact Live Verified Metrics |
| ---: | --- | --- | --- | --- |
| 1 | \`node scripts/verify-release-readiness.mjs\` | All | **PASS** | Real Ed25519 + filesystem checks |

#### 34.1b Contract/Simulator Proofs & Loopback Harnesses (\`contract_only\`)

| # | Script / Gate | Phase | Verdict | Exact Contract/Simulator Metrics |
| ---: | --- | --- | --- | --- |
| 2 | \`node scripts/eval-v53-clusters-dllm.ts\` | \`v5.3\` | **PASS (\`contract_only\`)** | Fast-dLLM/DConstrain simulated \`4.67x\` |
`;

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Pre-v6 Entry Gate G0.3: verify-claims-honesty CI Gate", () => {
  it("passes on the live repository via API and CLI with 100% CLM-132+ dual-field compliance and split §34.1", async () => {
    const report = await verifyClaimsHonesty({ rootDir: REPO_ROOT });
    expect(report.skipped).toBe(false);
    expect(report.ok, JSON.stringify(report.violations, null, 2)).toBe(true);
    expect(report.checkedClaims).toBeGreaterThanOrEqual(26);
    expect(report.dualFieldCompliant).toBe(report.checkedClaims);
    expect(report.benchmarksSplitChecked).toBe(true);
    expect(report.violations).toEqual([]);

    const { stdout } = await execFileAsync(process.execPath, [HONESTY_SCRIPT, "--json"], {
      cwd: REPO_ROOT,
    });
    const cliReport = JSON.parse(stdout) as {
      ok: boolean;
      checkedClaims: number;
      dualFieldCompliant: number;
      violations: unknown[];
    };
    expect(cliReport.ok).toBe(true);
    expect(cliReport.checkedClaims).toBeGreaterThanOrEqual(26);
    expect(cliReport.dualFieldCompliant).toBe(cliReport.checkedClaims);
    expect(cliReport.violations).toEqual([]);
  });

  it("rejects CLM-132+ rows missing Not proven: or Proven live: (or empty placeholders)", async () => {
    const root = await makeTempDir("astra-honesty-missing-fields-");
    await mkdir(join(root, "docs"), { recursive: true });
    await mkdir(join(root, "evals", "results"), { recursive: true });
    await mkdir(join(root, "src", "core"), { recursive: true });
    await writeFile(join(root, "src", "core", "realIo.ts"), 'import { readFile } from "node:fs/promises";\nexport const x = readFile;\n', "utf8");
    await writeFile(join(root, "evals", "results", "BENCHMARKS.md"), VALID_BENCHMARKS_SPLIT, "utf8");
    await writeFile(
      join(root, "docs", "CLAIMS.md"),
      [
        "# Claims Ledger",
        "| Claim ID | Source | Claim Summary | Code Location(s) | Proving Test(s) | Status |",
        "| --- | --- | --- | --- | --- | --- |",
        '| CLM-131 | `docs/CLAIMS.md` | Pre-v5 legacy row exempt from >=132 dual-field requirement | `src/core/realIo.ts` (`x`) | `tests/a.test.ts` :: "a" | verified |',
        '| CLM-132 | `docs/CLAIMS.md` | Missing Not proven field. **Proven live:** ran on Linux CI. | `src/core/realIo.ts` (`x`) | `tests/a.test.ts` :: "a" | verified |',
        '| CLM-133 | `docs/CLAIMS.md` | Missing Proven live field. **Not proven:** Windows clean VM. | `src/core/realIo.ts` (`x`) | `tests/a.test.ts` :: "a" | verified |',
        '| CLM-134 | `docs/CLAIMS.md` | Empty placeholder fields. **Proven live:** — **Not proven:** — | `src/core/realIo.ts` (`x`) | `tests/a.test.ts` :: "a" | verified |',
        "",
      ].join("\n"),
      "utf8",
    );

    const report = await verifyClaimsHonesty({ rootDir: root });
    expect(report.ok).toBe(false);
    expect(report.checkedClaims).toBe(3);
    expect(report.dualFieldCompliant).toBe(0);
    expect(report.violations.some((v) => v.claimId === "CLM-132" && v.code === "MISSING_NOT_PROVEN")).toBe(true);
    expect(report.violations.some((v) => v.claimId === "CLM-133" && v.code === "MISSING_PROVEN_LIVE")).toBe(true);
    expect(report.violations.some((v) => v.claimId === "CLM-134" && v.code === "MISSING_PROVEN_LIVE")).toBe(true);
    expect(report.violations.some((v) => v.claimId === "CLM-134" && v.code === "MISSING_NOT_PROVEN")).toBe(true);
  });

  it("rejects live_runtime claims backed by IO = [] modules or audited simulator blocklist modules", async () => {
    const root = await makeTempDir("astra-honesty-live-sim-");
    await mkdir(join(root, "docs"), { recursive: true });
    await mkdir(join(root, "evals", "results"), { recursive: true });
    await mkdir(join(root, "src", "core"), { recursive: true });
    await writeFile(join(root, "evals", "results", "BENCHMARKS.md"), VALID_BENCHMARKS_SPLIT, "utf8");

    // Pure IO = [] module (only type-only import + comment mentioning node:fs)
    await writeFile(
      join(root, "src", "core", "purePolicy.ts"),
      [
        '// Never imports node:fs or node:child_process at runtime',
        'import type { AddressInfo } from "node:net";',
        'import { createHash } from "node:crypto";',
        'export const hash = (s: string, _a?: AddressInfo) => createHash("sha256").update(s).digest("hex");',
      ].join("\n"),
      "utf8",
    );
    // Blocklisted simulator module that even imports node:http for loopback mock
    await writeFile(
      join(root, "src", "core", "reachyMiniSimulator.ts"),
      'import { createServer } from "node:http";\nexport const start = () => createServer();\n',
      "utf8",
    );
    // Genuine non-blocklisted real-I/O module
    await writeFile(
      join(root, "src", "core", "realRunner.ts"),
      'import { execFile } from "node:child_process";\nexport const run = execFile;\n',
      "utf8",
    );

    expect(inspectModuleIoImports('import type { Stats } from "node:fs"; // import "node:net"')).toEqual([]);
    expect(inspectModuleIoImports('import { createServer } from "node:tls"; import "@matter/main";')).toEqual([
      "@matter/main",
      "node:tls",
    ]);
    expect(isSimulatorOnlyCoreModule("src/core/blockDiffusionSidecar.ts")).toBe(true);
    expect(AUDITED_SIMULATOR_CORE_MODULES.has("reachyMiniSimulator.ts")).toBe(true);
    expect(AUDITED_SIMULATOR_CORE_MODULES.has("matter14Local.ts")).toBe(false);
    expect(AUDITED_SIMULATOR_CORE_MODULES.has("proofCarryingWasi.ts")).toBe(false);
    expect(AUDITED_SIMULATOR_CORE_MODULES.has("dreaming3Compartments.ts")).toBe(false);

    await writeFile(
      join(root, "docs", "CLAIMS.md"),
      [
        "# Claims Ledger",
        "| Claim ID | Source | Claim Summary | Code Location(s) | Proving Test(s) | Status |",
        "| --- | --- | --- | --- | --- | --- |",
        '| CLM-132 | `docs/CLAIMS.md` | Tagged `live_runtime` with IO=[] core module. **Proven live:** (`live_runtime`) unit math only. **Not proven:** real hardware. | `src/core/purePolicy.ts` (`hash`) | `tests/a.test.ts` :: "a" | verified |',
        '| CLM-133 | `docs/CLAIMS.md` | Tagged `live_runtime` with blocklisted simulator even with real wiring sibling. **Proven live:** (`live_runtime`) loopback HTTP mock. **Not proven:** physical robot hardware. | `src/core/reachyMiniSimulator.ts` (`start`); `src/core/realRunner.ts` (`run`) | `tests/a.test.ts` :: "a" | verified |',
        '| CLM-134 | `docs/CLAIMS.md` | Honest `contract_only` simulator row. **Proven live:** `contract_only` loopback mock (`0` hardware). **Not proven:** physical Reachy Mini robot; `live_runtime` execution scheduled v6.4. | `src/core/reachyMiniSimulator.ts` (`start`) | `tests/a.test.ts` :: "a" | verified |',
        '| CLM-135 | `docs/CLAIMS.md` | Genuine `live_runtime` row backed by real child_process runner. **Proven live:** (`live_runtime`) real host binary run. **Not proven:** macOS arm64 host. | `src/core/realRunner.ts` (`run`) | `tests/a.test.ts` :: "a" | verified |',
        "",
      ].join("\n"),
      "utf8",
    );

    const report = await verifyClaimsHonesty({ rootDir: root });
    expect(report.ok).toBe(false);
    expect(report.dualFieldCompliant).toBe(4);
    expect(
      report.violations.some((v) => v.claimId === "CLM-132" && v.code === "LIVE_RUNTIME_IO_EMPTY"),
    ).toBe(true);
    expect(
      report.violations.some(
        (v) => v.claimId === "CLM-133" && v.code === "LIVE_RUNTIME_SIMULATOR_BLOCKLIST",
      ),
    ).toBe(true);
    // Honest contract_only (CLM-134) and real-IO live_runtime (CLM-135) must NOT trigger violations
    expect(report.violations.some((v) => v.claimId === "CLM-134")).toBe(false);
    expect(report.violations.some((v) => v.claimId === "CLM-135")).toBe(false);
  });

  it("rejects unsplit BENCHMARKS.md §34.1 and simulator entries mixed into §34.1a Live Binary table", () => {
    const unsplit = [
      "### 34.1 Complete Integrated Roadmap v5.0–v5.4 Verification Gauntlet",
      "| # | Script | Verdict |",
      "| --- | --- | --- |",
      "| 1 | `eval-v53-clusters-dllm.ts` | PASS |",
    ].join("\n");
    const unsplitViolations = verifyBenchmarksSection34Split(unsplit);
    expect(unsplitViolations.some((v) => v.code === "BENCHMARKS_SECTION_34_1_UNSPLIT")).toBe(true);

    const mixed = [
      "### 34.1 Complete Integrated Roadmap v5.0–v5.4 Verification Gauntlet",
      "#### 34.1a Live Binary, GPU & Real-I/O Proofs",
      "| # | Script | Verdict |",
      "| --- | --- | --- |",
      "| 1 | `node scripts/eval-v53-clusters-dllm.ts` (Fast-dLLM `4.67x`) | PASS |",
      "#### 34.1b Contract/Simulator Proofs (`contract_only`)",
      "| # | Script | Verdict |",
      "| --- | --- | --- |",
      "| 2 | `node scripts/run-shadow-ifc-baseline.ts` | PASS |",
    ].join("\n");
    const mixedViolations = verifyBenchmarksSection34Split(mixed);
    expect(
      mixedViolations.some((v) => v.code === "BENCHMARKS_SECTION_34_1_MIXED_SIMULATOR"),
    ).toBe(true);

    expect(verifyBenchmarksSection34Split(VALID_BENCHMARKS_SPLIT)).toEqual([]);
  });

  it("parses dual honesty fields accurately and skip-passes synthetic fixture repos lacking CLAIMS & BENCHMARKS", async () => {
    const fields = extractDualHonestyFields(
      "Summary. **Proven live:** Real RTX PRO 4500 run. **Not proven:** Windows clean VM.",
    );
    expect(fields.hasProvenLive).toBe(true);
    expect(fields.hasNotProven).toBe(true);
    expect(fields.provenLiveText).toContain("RTX PRO 4500");
    expect(fields.notProvenText).toContain("Windows clean VM");

    const emptyRoot = await makeTempDir("astra-honesty-empty-");
    const skipped = await verifyClaimsHonesty({ rootDir: emptyRoot });
    expect(skipped.ok).toBe(true);
    expect(skipped.skipped).toBe(true);
  });

  it("blocks inline-code dual-field & live_runtime bypasses, catches non-core IO=[] modules, and parses live CLM-157 fields accurately", async () => {
    // 1. Live CLM-157 mentions `Proven live:` / `Not proven:` in backticks AND ends with real fields
    const liveClaims = await readFile(join(REPO_ROOT, "docs", "CLAIMS.md"), "utf8");
    const clm157 = parseClaimsTableRows(liveClaims).find((r) => r.claimId === "CLM-157");
    expect(clm157).toBeDefined();
    const clm157Fields = extractDualHonestyFields(clm157?.summary ?? "");
    expect(clm157Fields.hasProvenLive).toBe(true);
    expect(clm157Fields.hasNotProven).toBe(true);
    expect(clm157Fields.provenLiveText).toMatch(/^Real Node 24 CLI and Vitest execution/);
    expect(clm157Fields.notProvenText).toMatch(/^Execution against the verifier-owned/);

    // 2. Fixture testing both inline-code bypasses and non-core IO=[] live_runtime
    const root = await makeTempDir("astra-honesty-inline-bypass-");
    await mkdir(join(root, "docs"), { recursive: true });
    await mkdir(join(root, "evals", "results"), { recursive: true });
    await mkdir(join(root, "src", "core"), { recursive: true });
    await mkdir(join(root, "src", "shared"), { recursive: true });
    await writeFile(join(root, "evals", "results", "BENCHMARKS.md"), VALID_BENCHMARKS_SPLIT, "utf8");
    await writeFile(
      join(root, "src", "core", "blockDiffusionSidecar.ts"),
      "export const sim = () => 4.67;\n",
      "utf8",
    );
    await writeFile(
      join(root, "src", "shared", "pureSharedHelper.ts"),
      "export const pure = (x: number) => x + 1;\n",
      "utf8",
    );

    await writeFile(
      join(root, "docs", "CLAIMS.md"),
      [
        "# Claims Ledger",
        "| Claim ID | Source | Claim Summary | Code Location(s) | Proving Test(s) | Status |",
        "| --- | --- | --- | --- | --- | --- |",
        '| CLM-132 | `docs/CLAIMS.md` | Adds `Proven live:` and `Not proven:` fields without actually including either field. | `src/shared/pureSharedHelper.ts` (`pure`) | `tests/a.test.ts` :: "a" | verified |',
        '| CLM-133 | `docs/CLAIMS.md` | Mentions `Proven live:` and `Not proven:` in prose before fake live claim. **Proven live:** (`live_runtime`) fake simulator run. **Not proven:** real weights. | `src/core/blockDiffusionSidecar.ts` (`sim`) | `tests/a.test.ts` :: "a" | verified |',
        '| CLM-134 | `docs/CLAIMS.md` | Non-core pure shared helper tagged live. **Proven live:** (`live_runtime`) pure math only. **Not proven:** real OS I/O. | `src/shared/pureSharedHelper.ts` (`pure`) | `tests/a.test.ts` :: "a" | verified |',
        "",
      ].join("\n"),
      "utf8",
    );

    const report = await verifyClaimsHonesty({ rootDir: root });
    expect(report.ok).toBe(false);
    expect(report.violations.some((v) => v.claimId === "CLM-132" && v.code === "MISSING_PROVEN_LIVE")).toBe(true);
    expect(report.violations.some((v) => v.claimId === "CLM-132" && v.code === "MISSING_NOT_PROVEN")).toBe(true);
    expect(
      report.violations.some(
        (v) => v.claimId === "CLM-133" && v.code === "LIVE_RUNTIME_SIMULATOR_BLOCKLIST",
      ),
    ).toBe(true);
    expect(
      report.violations.some(
        (v) => v.claimId === "CLM-134" && v.code === "LIVE_RUNTIME_IO_EMPTY",
      ),
    ).toBe(true);
  });
});
