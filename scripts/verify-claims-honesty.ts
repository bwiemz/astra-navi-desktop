#!/usr/bin/env node
/**
 * CI & Release-Readiness Gate: `docs/CLAIMS.md` Dual-Field Honesty & `BENCHMARKS.md` §34.1 Split.
 *
 * Enforces Pre-v6 Entry Gate `G0.3` invariants:
 * 1. Every `CLM-N` row with `N >= 132` in `docs/CLAIMS.md` contains non-empty **`Proven live:`**
 *    AND **`Not proven:`** fields.
 * 2. Any row tagged `live_runtime` (or positively claiming live runtime execution) MUST NOT cite
 *    audited simulator-only `src/core/` modules or exclusively `IO = []` `src/` modules
 *    (checked via both static runtime I/O import inspection and an explicit audited simulator
 *    blocklist until replaced by real external runtimes in `v6.2`).
 * 3. `evals/results/BENCHMARKS.md` `§34.1` is cleanly split into **"Live Binary"** and
 *    **"Contract/Simulator Proofs"** subsections so pure TypeScript simulators and loopback mocks
 *    are never mixed into live GPU/hardware proof tables.
 *
 * Usage:
 *   node scripts/verify-claims-honesty.ts
 *   node scripts/verify-claims-honesty.ts --json
 *   node scripts/verify-claims-honesty.ts --root /path/to/repo
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const MIN_DUAL_FIELD_CLAIM_NUMBER = 132;

/**
 * Audited `src/core/` simulator / loopback-stub / JSON-fixture modules that MUST NOT back
 * `live_runtime` claims until replaced by real external runtimes in Roadmap `v6.2`.
 */
export const AUDITED_SIMULATOR_CORE_MODULES: ReadonlySet<string> = new Set([
  "blockDiffusionSidecar.ts",
  "dconstrainCompiler.ts",
  "hostRamKvTiering.ts",
  "reachyMiniSimulator.ts",
  "matter14Local.ts",
  "proofCarryingWasi.ts",
  "dreaming3Compartments.ts",
]);

/**
 * Real runtime I/O module specifiers recognized by static import analysis.
 * Modules importing none of these (and not delegating through a non-blocklisted real-I/O module)
 * are classified as `IO = []`.
 */
export const REAL_IO_IMPORT_SPECIFIERS: ReadonlySet<string> = new Set([
  "node:child_process",
  "child_process",
  "node:net",
  "net",
  "node:tls",
  "tls",
  "node:http",
  "http",
  "node:https",
  "https",
  "node:dgram",
  "dgram",
  "node:fs",
  "node:fs/promises",
  "fs",
  "fs/promises",
  "better-sqlite3",
  "electron",
]);

export const REAL_IO_IMPORT_PREFIXES: readonly string[] = ["@matter/"];

export interface ParsedClaimRow {
  readonly claimId: string;
  readonly claimNumber: number;
  readonly line: number;
  readonly rawLine: string;
  readonly source: string;
  readonly summary: string;
  readonly codeLocations: string;
  readonly provingTests: string;
  readonly status: string;
}

export interface DualHonestyFields {
  readonly hasProvenLive: boolean;
  readonly hasNotProven: boolean;
  readonly provenLiveText: string;
  readonly notProvenText: string;
}

export type ClaimsHonestyViolationCode =
  | "MISSING_CLAIMS_MD"
  | "MISSING_PROVEN_LIVE"
  | "MISSING_NOT_PROVEN"
  | "LIVE_RUNTIME_SIMULATOR_BLOCKLIST"
  | "LIVE_RUNTIME_IO_EMPTY"
  | "BENCHMARKS_SECTION_34_1_MISSING"
  | "BENCHMARKS_SECTION_34_1_UNSPLIT"
  | "BENCHMARKS_SECTION_34_1_MIXED_SIMULATOR";

export interface ClaimsHonestyViolation {
  readonly code: ClaimsHonestyViolationCode;
  readonly claimId?: string;
  readonly line?: number;
  readonly detail: string;
}

export interface ClaimsHonestyReport {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly rootDir: string;
  readonly checkedClaims: number;
  readonly dualFieldCompliant: number;
  readonly liveRuntimeChecked: number;
  readonly benchmarksSplitChecked: boolean;
  readonly violations: readonly ClaimsHonestyViolation[];
  readonly detail: string;
}

export interface VerifyClaimsHonestyOptions {
  readonly rootDir?: string;
  readonly minClaimNumber?: number;
  readonly requireBenchmarks?: boolean;
}

/** Parses numeric suffix of a `CLM-NNN` identifier, or `null` if invalid. */
export function parseClaimNumber(claimId: string): number | null {
  const m = /^CLM-(\d{2,})$/.exec(claimId.trim());
  if (!m?.[1]) return null;
  const num = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(num) ? num : null;
}

/** Parses all 6-column `CLM-*` Markdown table rows from `docs/CLAIMS.md`. */
export function parseClaimsTableRows(markdown: string): ParsedClaimRow[] {
  const rows: ParsedClaimRow[] = [];
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed.startsWith("|")) continue;
    if (/^\|\s*Claim ID\s*\|/i.test(trimmed)) continue;
    if (/^\|\s*[-: ]+\|/.test(trimmed)) continue;

    const cells = trimmed
      .slice(1, trimmed.endsWith("|") ? -1 : undefined)
      .split(/(?<!\\)\|/)
      .map((cell) => cell.replaceAll("\\|", "|").trim());

    if (cells.length !== 6) continue;
    const claimId = cells[0] ?? "";
    const claimNumber = parseClaimNumber(claimId);
    if (claimNumber === null) continue;

    rows.push({
      claimId,
      claimNumber,
      line: i + 1,
      rawLine: trimmed,
      source: cells[1] ?? "",
      summary: cells[2] ?? "",
      codeLocations: cells[3] ?? "",
      provingTests: cells[4] ?? "",
      status: cells[5] ?? "",
    });
  }
  return rows;
}

function hasSubstantiveContent(value: string): boolean {
  const cleaned = value
    .replace(/[*_`~()[\]{}.,;:—–\-/\\]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return /[A-Za-z0-9]{2,}/.test(cleaned);
}

/**
 * Masks inline backticked code spans (e.g. `` `Proven live:` ``) and double-quoted label
 * mentions (`"Proven live:"` / `"Not proven:"`) with equal-length spaces so character
 * offsets stay 1-to-1 with `text` and prose mentions can never masquerade as real fields.
 */
export function maskInlineCodeSpans(text: string): string {
  // 1. Mask multi- and single-backtick inline code spans (preserving exact string length).
  const withoutBackticks = text.replace(/(`+)([\s\S]*?)\1/g, (match) => " ".repeat(match.length));
  // 2. Mask quoted field-label prose references like "Proven live:" / "Not proven:".
  return withoutBackticks.replace(
    /"\s*(?:Proven\s+live:|Not\s+proven:)\s*"/gi,
    (match) => " ".repeat(match.length),
  );
}

interface DualFieldMatchSpans {
  readonly provenMatch: RegExpExecArray | null;
  readonly notProvenMatch: RegExpExecArray | null;
}

function locateDualFieldMarkers(text: string): DualFieldMatchSpans {
  const masked = maskInlineCodeSpans(text);
  const provenRe = /(?:\*\*|__)?\bProven\s+live:(?:\*\*|__)?/i;
  const notProvenRe = /(?:\*\*|__)?\bNot\s+proven:(?:\*\*|__)?/i;
  return {
    provenMatch: provenRe.exec(masked),
    notProvenMatch: notProvenRe.exec(masked),
  };
}

/**
 * Extracts explicit **`Proven live:`** and **`Not proven:`** fields from a claim summary/row.
 * Inline backticked mentions (`` `Proven live:` `` / `` `Not proven:` ``) are masked so prose
 * descriptions cannot satisfy the gate or truncate subsequent `live_runtime` claims.
 */
export function extractDualHonestyFields(text: string): DualHonestyFields {
  const { provenMatch, notProvenMatch } = locateDualFieldMarkers(text);

  let provenLiveText = "";
  let notProvenText = "";

  if (provenMatch) {
    const start = provenMatch.index + provenMatch[0].length;
    const end =
      notProvenMatch && notProvenMatch.index > start ? notProvenMatch.index : text.length;
    provenLiveText = text.slice(start, end).trim();
  }

  if (notProvenMatch) {
    const start = notProvenMatch.index + notProvenMatch[0].length;
    const end =
      provenMatch && provenMatch.index > start ? provenMatch.index : text.length;
    notProvenText = text.slice(start, end).trim();
  }

  return {
    hasProvenLive: Boolean(provenMatch) && hasSubstantiveContent(provenLiveText),
    hasNotProven: Boolean(notProvenMatch) && hasSubstantiveContent(notProvenText),
    provenLiveText,
    notProvenText,
  };
}

/**
 * Strips comments from TypeScript/JavaScript source text so comment mentions of `node:fs`
 * do not masquerade as real runtime imports.
 */
function stripCommentsSimple(sourceText: string): string {
  let out = "";
  let i = 0;
  let quote: '"' | "'" | "`" | null = null;
  while (i < sourceText.length) {
    const ch = sourceText[i] ?? "";
    const next = sourceText[i + 1] ?? "";
    if (quote !== null) {
      out += ch;
      if (ch === "\\" && i + 1 < sourceText.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < sourceText.length && sourceText[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < sourceText.length && !(sourceText[i] === "*" && sourceText[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function isRealIoSpecifier(specifier: string): boolean {
  const s = specifier.trim();
  if (REAL_IO_IMPORT_SPECIFIERS.has(s)) return true;
  return REAL_IO_IMPORT_PREFIXES.some((prefix) => s.startsWith(prefix));
}

function namedImportClauseIsAllTypes(clause: string): boolean {
  const braceMatch = /^\{([\s\S]*)\}$/.exec(clause.trim());
  if (!braceMatch?.[1]) return false;
  const parts = braceMatch[1]
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return true;
  return parts.every((p) => /^type\s+/.test(p));
}

/**
 * Statically inspects a TS/JS source file for non-type runtime I/O imports
 * (`node:child_process`, `node:net`, `node:tls`, `node:http`, `node:https`,
 * `node:dgram`, `node:fs`, `better-sqlite3`, `electron`, `@matter/`).
 */
export function inspectModuleIoImports(sourceText: string): string[] {
  const code = stripCommentsSimple(sourceText);
  const found = new Set<string>();

  // 1. Static ES import declarations: `import ... from "spec"` and side-effect `import "spec"`.
  const staticImportRe = /\bimport\s+([\s\S]*?)\s+from\s+["']([^"']+)["']|\bimport\s+["']([^"']+)["']/g;
  for (const match of code.matchAll(staticImportRe)) {
    const clause = match[1];
    const spec = (match[2] ?? match[3] ?? "").trim();
    if (!spec || !isRealIoSpecifier(spec)) continue;
    if (clause !== undefined) {
      const trimmedClause = clause.trim();
      if (/^type\b/.test(trimmedClause)) continue;
      if (namedImportClauseIsAllTypes(trimmedClause)) continue;
    }
    found.add(spec);
  }

  // 2. Re-exports: `export { ... } from "spec"` / `export * from "spec"`.
  const reExportRe = /\bexport\s+(?!type\b)([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
  for (const match of code.matchAll(reExportRe)) {
    const clause = match[1] ?? "";
    const spec = (match[2] ?? "").trim();
    if (!spec || !isRealIoSpecifier(spec)) continue;
    if (namedImportClauseIsAllTypes(clause)) continue;
    found.add(spec);
  }

  // 3. Dynamic `import("spec")` and CommonJS `require("spec")`.
  const dynamicRe = /\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of code.matchAll(dynamicRe)) {
    const spec = (match[1] ?? "").trim();
    if (spec && isRealIoSpecifier(spec)) {
      found.add(spec);
    }
  }

  return [...found].sort((a, b) => a.localeCompare(b));
}

/** Returns true when a repo-relative module path is on the audited simulator blocklist. */
export function isSimulatorOnlyCoreModule(relPath: string): boolean {
  const norm = relPath.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  const name = basename(norm);
  if (!AUDITED_SIMULATOR_CORE_MODULES.has(name)) return false;
  return norm === name || norm.startsWith("src/core/");
}

/**
 * Determines whether a `CLAIMS.md` row positively tags or claims `live_runtime` execution
 * (ignoring occurrences inside the real `Not proven:` disclaimer or explicit negations, and
 * ignoring inline-backticked `` `Not proven:` `` prose mentions).
 */
export function rowClaimsLiveRuntime(row: ParsedClaimRow): boolean {
  const fields = extractDualHonestyFields(row.summary);
  const { provenMatch, notProvenMatch } = locateDualFieldMarkers(row.summary);

  let summaryWithoutNotProven = row.summary;
  if (notProvenMatch) {
    const npStart = notProvenMatch.index;
    const npEnd =
      provenMatch && provenMatch.index > npStart ? provenMatch.index : row.summary.length;
    summaryWithoutNotProven = `${row.summary.slice(0, npStart)} ${row.summary.slice(npEnd)}`;
  }

  const positiveCorpus = `${row.status}\n${summaryWithoutNotProven}\n${fields.provenLiveText}`;

  // Strip explicitly negated forms like "not live_runtime", "never `live_runtime`", "non-live_runtime".
  const withoutNegated = positiveCorpus
    .replace(
      /\b(?:not|never|no|non-?)\s+[`*_]*live[_ ]runtime[`*_]*/gi,
      "",
    )
    .replace(
      /\bnot\s+claimed\s+as\s+[`*_]*live[_ ]runtime[`*_]*/gi,
      "",
    );

  if (/(?:^|[^A-Za-z0-9_-])live_runtime(?:$|[^A-Za-z0-9_-])/i.test(withoutNegated)) {
    return true;
  }
  if (/\blive\s+runtime\s+execution\b/i.test(withoutNegated)) {
    return true;
  }
  return false;
}

/** Extracts repo-relative `src/` TypeScript/JavaScript paths cited in a markdown cell. */
export function extractCitedSrcModules(cellText: string): string[] {
  const out = new Set<string>();
  const re = /`(src\/[A-Za-z0-9_./-]+\.(?:ts|tsx|mts|js|mjs))`/g;
  for (const m of cellText.matchAll(re)) {
    if (m[1]) out.add(m[1]);
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

const SIMULATOR_TABLE_MARKERS: readonly RegExp[] = [
  /\bFast-dLLM\b/i,
  /\bDConstrain\b/i,
  /\bHostRamKvTier/i,
  /\beval-v53-clusters-dllm\.ts\b/i,
  /\beval-v54-dreaming3-pcc\.ts\b/i,
  /\beval-v54-reachy-mini\.ts\b/i,
  /\bProofCarryingWasi\b/i,
  /\breachyMiniSimulator\.ts\b/i,
  /\bblockDiffusionSidecar\.ts\b/i,
  /\bdconstrainCompiler\.ts\b/i,
];

function extractMarkdownTableDataRows(sectionText: string): string[] {
  const rows: string[] = [];
  let seenHeader = false;
  let seenSep = false;
  for (const rawLine of sectionText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("|")) {
      seenHeader = false;
      seenSep = false;
      continue;
    }
    if (!seenHeader) {
      seenHeader = true;
      continue;
    }
    if (!seenSep && /^\|\s*:?-+:?(?:\s*\|\s*:?-+:?)+\s*\|?$/.test(trimmed)) {
      seenSep = true;
      continue;
    }
    if (seenHeader && seenSep) {
      rows.push(trimmed);
    }
  }
  return rows;
}

/**
 * Verifies that `evals/results/BENCHMARKS.md` `§34.1` contains separate **"Live Binary"**
 * and **"Contract/Simulator Proofs"** subsections, with zero simulator rows mixed into the
 * live hardware/binary table.
 */
export function verifyBenchmarksSection34Split(
  benchmarksMarkdown: string,
): ClaimsHonestyViolation[] {
  const violations: ClaimsHonestyViolation[] = [];

  const startMatch = /^###\s+34\.1\b.*$/m.exec(benchmarksMarkdown);
  if (!startMatch) {
    violations.push({
      code: "BENCHMARKS_SECTION_34_1_MISSING",
      detail: "evals/results/BENCHMARKS.md is missing the `### 34.1` section.",
    });
    return violations;
  }

  const afterStart = benchmarksMarkdown.slice(startMatch.index + startMatch[0].length);
  const nextSectionMatch = /^#{2,3}\s+/m.exec(afterStart);
  const sectionBody = nextSectionMatch ? afterStart.slice(0, nextSectionMatch.index) : afterStart;

  const headingMatches = [...sectionBody.matchAll(/^(####\s+.+)$/gm)];
  const liveHeading = headingMatches.find((m) => /\blive\s+binary\b/i.test(m[1] ?? ""));
  const contractHeading = headingMatches.find((m) =>
    /\bcontract\b[\s,/&-]*(?:loopback[\s,/&-]*)*(?:&[\s,/&-]*)*\bsimulator\s+proofs\b/i.test(
      m[1] ?? "",
    ),
  );

  if (!liveHeading || !contractHeading) {
    violations.push({
      code: "BENCHMARKS_SECTION_34_1_UNSPLIT",
      detail:
        'evals/results/BENCHMARKS.md §34.1 must contain both "Live Binary" and "Contract/Simulator Proofs" `####` subsections.',
    });
    return violations;
  }

  // Ensure no unsplit table appears directly under `### 34.1` before the first `####` subsection.
  const firstHeadingIdx = Math.min(liveHeading.index ?? 0, contractHeading.index ?? 0);
  const preambleRows = extractMarkdownTableDataRows(sectionBody.slice(0, firstHeadingIdx));
  if (preambleRows.length > 0) {
    violations.push({
      code: "BENCHMARKS_SECTION_34_1_UNSPLIT",
      detail:
        "evals/results/BENCHMARKS.md §34.1 has raw table rows before the Live Binary / Contract-Simulator split headings.",
    });
  }

  const sliceSubsection = (heading: RegExpExecArray): string => {
    const start = (heading.index ?? 0) + heading[0].length;
    const nextHeading = headingMatches.find((h) => (h.index ?? 0) > (heading.index ?? 0));
    const end = nextHeading?.index ?? sectionBody.length;
    return sectionBody.slice(start, end);
  };

  const liveBody = sliceSubsection(liveHeading);
  const contractBody = sliceSubsection(contractHeading);

  const liveRows = extractMarkdownTableDataRows(liveBody);
  const contractRows = extractMarkdownTableDataRows(contractBody);

  if (liveRows.length === 0) {
    violations.push({
      code: "BENCHMARKS_SECTION_34_1_UNSPLIT",
      detail: 'evals/results/BENCHMARKS.md §34.1 "Live Binary" subsection contains no proof table rows.',
    });
  }
  if (contractRows.length === 0) {
    violations.push({
      code: "BENCHMARKS_SECTION_34_1_UNSPLIT",
      detail:
        'evals/results/BENCHMARKS.md §34.1 "Contract/Simulator Proofs" subsection contains no proof table rows.',
    });
  }

  for (const row of liveRows) {
    for (const marker of SIMULATOR_TABLE_MARKERS) {
      if (marker.test(row)) {
        violations.push({
          code: "BENCHMARKS_SECTION_34_1_MIXED_SIMULATOR",
          detail: `Simulator/contract entry matched ${marker.source} inside §34.1 Live Binary table: ${row.slice(0, 140)}`,
        });
        break;
      }
    }
  }

  return violations;
}

/**
 * Runs the full `G0.3` dual-field `CLAIMS.md` honesty and `BENCHMARKS.md §34.1` split check.
 * Backward-compatible with synthetic fixture repos lacking both `docs/CLAIMS.md` and
 * `evals/results/BENCHMARKS.md`.
 */
export async function verifyClaimsHonesty(
  options: VerifyClaimsHonestyOptions = {},
): Promise<ClaimsHonestyReport> {
  const rootDir = resolve(options.rootDir ?? DEFAULT_REPO_ROOT);
  const minClaimNumber = options.minClaimNumber ?? MIN_DUAL_FIELD_CLAIM_NUMBER;
  const claimsPath = join(rootDir, "docs", "CLAIMS.md");
  const benchmarksPath = join(rootDir, "evals", "results", "BENCHMARKS.md");

  const hasClaims = existsSync(claimsPath);
  const hasBenchmarks = existsSync(benchmarksPath);

  if (!hasClaims && !hasBenchmarks) {
    return {
      ok: true,
      skipped: true,
      rootDir,
      checkedClaims: 0,
      dualFieldCompliant: 0,
      liveRuntimeChecked: 0,
      benchmarksSplitChecked: false,
      violations: [],
      detail: "Skipped: rootDir has neither docs/CLAIMS.md nor evals/results/BENCHMARKS.md",
    };
  }

  const violations: ClaimsHonestyViolation[] = [];
  let checkedClaims = 0;
  let dualFieldCompliant = 0;
  let liveRuntimeChecked = 0;
  let anyRowCitesBenchmarks = false;

  if (hasClaims) {
    const claimsMd = await readFile(claimsPath, "utf8");
    const rows = parseClaimsTableRows(claimsMd);
    const targetRows = rows.filter((r) => r.claimNumber >= minClaimNumber);
    checkedClaims = targetRows.length;

    const moduleIoCache = new Map<string, string[]>();
    const getModuleIo = async (relPath: string): Promise<string[]> => {
      const cached = moduleIoCache.get(relPath);
      if (cached !== undefined) return cached;
      const fullPath = join(rootDir, relPath);
      if (!existsSync(fullPath)) {
        moduleIoCache.set(relPath, []);
        return [];
      }
      const src = await readFile(fullPath, "utf8");
      const io = inspectModuleIoImports(src);
      moduleIoCache.set(relPath, io);
      return io;
    };

    for (const row of targetRows) {
      if (row.rawLine.includes("evals/results/BENCHMARKS.md")) {
        anyRowCitesBenchmarks = true;
      }

      // (a) Dual-field honesty: every row >= CLM-132 MUST contain non-empty Proven live + Not proven.
      const fields = extractDualHonestyFields(row.summary);
      let rowDualOk = true;
      if (!fields.hasProvenLive) {
        rowDualOk = false;
        violations.push({
          code: "MISSING_PROVEN_LIVE",
          claimId: row.claimId,
          line: row.line,
          detail: `${row.claimId} (line ${row.line}): missing non-empty "Proven live:" field.`,
        });
      }
      if (!fields.hasNotProven) {
        rowDualOk = false;
        violations.push({
          code: "MISSING_NOT_PROVEN",
          claimId: row.claimId,
          line: row.line,
          detail: `${row.claimId} (line ${row.line}): missing non-empty "Not proven:" field.`,
        });
      }
      if (rowDualOk) {
        dualFieldCompliant += 1;
      }

      // (b) live_runtime rows MUST NOT cite simulator-blocklisted or exclusively IO = [] src/core modules.
      if (rowClaimsLiveRuntime(row)) {
        liveRuntimeChecked += 1;
        const citedSrc = extractCitedSrcModules(row.codeLocations);
        const blocklisted: string[] = [];
        const ioEmpty: string[] = [];
        const realIo: string[] = [];

        for (const relPath of citedSrc) {
          if (isSimulatorOnlyCoreModule(relPath)) {
            blocklisted.push(relPath);
            continue;
          }
          const ioImports = await getModuleIo(relPath);
          if (ioImports.length === 0) {
            ioEmpty.push(relPath);
          } else {
            realIo.push(relPath);
          }
        }

        if (blocklisted.length > 0) {
          violations.push({
            code: "LIVE_RUNTIME_SIMULATOR_BLOCKLIST",
            claimId: row.claimId,
            line: row.line,
            detail: `${row.claimId} claims live_runtime while citing audited simulator-only module(s): ${blocklisted.join(", ")}.`,
          });
        }

        if (citedSrc.length > 0 && realIo.length === 0 && blocklisted.length === 0) {
          violations.push({
            code: "LIVE_RUNTIME_IO_EMPTY",
            claimId: row.claimId,
            line: row.line,
            detail: `${row.claimId} claims live_runtime while citing exclusively IO = [] src/ modules: ${ioEmpty.join(", ")}.`,
          });
        }
      }
    }
  } else if (options.requireBenchmarks !== true) {
    violations.push({
      code: "MISSING_CLAIMS_MD",
      detail: "docs/CLAIMS.md is missing while evals/results/BENCHMARKS.md exists.",
    });
  }

  let benchmarksSplitChecked = false;
  if (hasBenchmarks) {
    benchmarksSplitChecked = true;
    const benchmarksMd = await readFile(benchmarksPath, "utf8");
    violations.push(...verifyBenchmarksSection34Split(benchmarksMd));
  } else if (options.requireBenchmarks === true || anyRowCitesBenchmarks) {
    benchmarksSplitChecked = true;
    violations.push({
      code: "BENCHMARKS_SECTION_34_1_MISSING",
      detail: "evals/results/BENCHMARKS.md is missing (required to verify §34.1 split).",
    });
  }

  const ok = violations.length === 0;
  return {
    ok,
    skipped: false,
    rootDir,
    checkedClaims,
    dualFieldCompliant,
    liveRuntimeChecked,
    benchmarksSplitChecked,
    violations,
    detail: ok
      ? `${dualFieldCompliant}/${checkedClaims} CLM-${minClaimNumber}+ rows carry Proven live + Not proven fields (${liveRuntimeChecked} live_runtime audited, 0 IO=[]/simulator violations${benchmarksSplitChecked ? ", BENCHMARKS.md §34.1 split verified" : ""})`
      : `${violations.length} claims-honesty violation(s): ${violations
          .slice(0, 5)
          .map((v) => `[${v.code}] ${v.detail}`)
          .join("; ")}`,
  };
}

/** Alias matching sibling check scripts (`checkDocCounts`, `checkCatalogPins`). */
export const checkClaimsHonesty = verifyClaimsHonesty;

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const argv = process.argv.slice(2);
  const asJson = argv.includes("--json");
  const rootIdx = argv.indexOf("--root");
  const rootDir = rootIdx !== -1 ? argv[rootIdx + 1] : undefined;
  const minIdx = argv.indexOf("--min-claim");
  const minRaw = minIdx !== -1 ? argv[minIdx + 1] : undefined;
  const parsedMin = minRaw ? Number.parseInt(minRaw, 10) : undefined;
  const minClaimNumber =
    parsedMin !== undefined && Number.isSafeInteger(parsedMin) ? parsedMin : undefined;

  const report = await verifyClaimsHonesty({
    ...(rootDir ? { rootDir } : {}),
    ...(minClaimNumber !== undefined ? { minClaimNumber } : {}),
  });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Claims Honesty Check: ${report.ok ? "PASS" : "FAIL"} — ${report.detail}`);
    for (const v of report.violations) {
      console.error(`  - [${v.code}] ${v.detail}`);
    }
  }
  if (!report.ok) {
    process.exitCode = 1;
  }
}
