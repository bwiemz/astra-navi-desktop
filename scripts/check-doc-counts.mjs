#!/usr/bin/env node
/**
 * Zero-dependency documentation drift gate: live test/plugin counts and claims-ledger paths.
 *
 * 1. Live counts, computed from disk (never typed by hand):
 *    - `unit`    — Vitest unit files: `tests/*.test.ts`. The one nested unit folder,
 *                  `tests/selfRepairCodeFix/` (the tests her own-code fixes add), is left out of the
 *                  count on purpose (self-repair part 3 spec, §5.4).
 *    - `e2e`     — E2E files: `tests/e2e/**\/*.e2e.ts` (the `vitest.e2e.config.ts` include).
 *    - `plugins` — signed bundled plugins: each `plugins/<dir>/` holding both `manifest.json` and
 *                  `manifest.sig` (what `scripts/sign-plugins.ts` signs and `--verify` checks).
 * 2. `README.md` holds those counts only inside generated markers:
 *        <!-- counts:unit -->619<!-- /counts -->
 *    `--write` refreshes every marker; check mode (the default) fails when a marker is missing,
 *    unknown, or stale.
 * 3. Contradiction scan over `README.md` and `SECURITY.md` (outside the markers): a test-file count
 *    ("N unit files", "N E2E files", "N/N … files") or bundled-plugin count ("N bundled plugins")
 *    that differs from the live count fails, and so does any hand-typed test-case total
 *    ("N tests", "N passed", "N skipped"), which this script cannot compute without running the
 *    suites and which therefore always drifts.
 * 4. Every repo path cited in `docs/CLAIMS.md` (code spans and Markdown links whose first segment is
 *    a repo directory, plus root documents such as `README.md`) must exist on disk. There is no
 *    allowlist: work that has not landed in this tree is described in prose, not cited as a path.
 *
 * Usage:
 *   node scripts/check-doc-counts.mjs           # check; exits 1 on any drift
 *   node scripts/check-doc-counts.mjs --write   # refresh README.md markers, then check
 *   node scripts/check-doc-counts.mjs --json    # machine-readable report
 */

import console from "node:console";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Keys a README `<!-- counts:<key> -->` marker may name. */
export const COUNT_KEYS = Object.freeze(["unit", "e2e", "plugins"]);

/** Documents scanned for hand-typed test/plugin counts that contradict the live ones. */
export const COUNT_SCANNED_DOCS = Object.freeze(["README.md", "SECURITY.md"]);

const MARKER_RE = /<!-- counts:([A-Za-z0-9_-]+) -->([^<]*)<!-- \/counts -->/g;

/** Top-level repo directories whose cited paths must exist (plus any directory present at root). */
const KNOWN_REPO_DIRS = new Set([
  ".github",
  "assets",
  "bench",
  "browser-bridge",
  "build",
  "docs",
  "evals",
  "examples",
  "hands",
  "ide-bridge",
  "ios-app",
  "packaging",
  "phone-app",
  "plugins",
  "scripts",
  "src",
  "station-client-core",
  "tests",
  "train",
  "voice-server",
  "wasm-plugins-v2",
  "wear-app",
  "wit",
  "xr-app",
]);

/** Generated or vendored directories that are never cited as committed paths. */
const NON_REPO_DIRS = new Set(["node_modules", "out", "dist", ".git"]);

const ROOT_FILE_RE =
  /^(?:(?:README|PRIVACY|SECURITY|CHANGELOG|CONTRIBUTING|NOTICE)\.md|LICENSE|package\.json|package-lock\.json|electron-builder\.yml|electron\.vite\.config\.ts|eslint\.config\.js|vitest(?:\.e2e)?\.config\.ts|tsconfig(?:\.[a-z]+)?\.json)$/;

const numberFormat = new Intl.NumberFormat("en-US");

/** @param {number} n */
export function formatCount(n) {
  return numberFormat.format(n);
}

/** @param {string} text */
function parseCount(text) {
  const cleaned = text.replace(/[`*,\s]/g, "");
  return /^\d+$/.test(cleaned) ? Number(cleaned) : Number.NaN;
}

/**
 * @param {string} dir
 * @param {(name: string) => boolean} accept
 * @returns {Promise<number>}
 */
async function countFilesRecursive(dir, accept) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      total += await countFilesRecursive(join(dir, entry.name), accept);
    } else if (entry.isFile() && accept(entry.name)) {
      total += 1;
    }
  }
  return total;
}

/**
 * Computes the live counts from disk.
 * @param {string} [rootDir]
 * @returns {Promise<{ unit: number; e2e: number; plugins: number }>}
 */
export async function computeLiveCounts(rootDir = DEFAULT_REPO_ROOT) {
  const root = resolve(rootDir);
  const testsDir = join(root, "tests");
  let unit = 0;
  if (existsSync(testsDir)) {
    for (const entry of await readdir(testsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".test.ts")) unit += 1;
    }
  }
  const e2e = await countFilesRecursive(join(testsDir, "e2e"), (name) => name.endsWith(".e2e.ts"));
  let plugins = 0;
  const pluginsDir = join(root, "plugins");
  if (existsSync(pluginsDir)) {
    for (const entry of await readdir(pluginsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(pluginsDir, entry.name);
      if (existsSync(join(dir, "manifest.json")) && existsSync(join(dir, "manifest.sig"))) {
        plugins += 1;
      }
    }
  }
  return { unit, e2e, plugins };
}

/**
 * Rewrites every known `<!-- counts:<key> -->…<!-- /counts -->` marker with the live value.
 * @param {string} markdown
 * @param {Record<string, number>} counts
 */
export function applyCountMarkers(markdown, counts) {
  return markdown.replace(MARKER_RE, (whole, key) =>
    Object.hasOwn(counts, key)
      ? `<!-- counts:${key} -->${formatCount(counts[key])}<!-- /counts -->`
      : whole,
  );
}

/**
 * Checks the README markers against the live counts.
 * @param {string} markdown
 * @param {Record<string, number>} counts
 * @returns {string[]}
 */
export function checkCountMarkers(markdown, counts) {
  const failures = [];
  const seen = new Set();
  for (const match of markdown.matchAll(MARKER_RE)) {
    const key = match[1] ?? "";
    const raw = match[2] ?? "";
    seen.add(key);
    if (!Object.hasOwn(counts, key)) {
      failures.push(`README.md: unknown counts marker "${key}" (allowed: ${COUNT_KEYS.join(", ")})`);
      continue;
    }
    const value = parseCount(raw);
    if (value !== counts[key]) {
      failures.push(
        `README.md: counts:${key} marker says "${raw.trim()}" but the live count is ${formatCount(counts[key])} (run node scripts/check-doc-counts.mjs --write)`,
      );
    }
  }
  for (const key of COUNT_KEYS) {
    if (!seen.has(key)) {
      failures.push(`README.md: missing <!-- counts:${key} --> marker`);
    }
  }
  return failures;
}

// A word that does not start with a digit ("E2E" and "5-tier" are allowed; "§" marks a marker).
const WORD = String.raw`[A-Za-z&(][^\s|<>§]*`;
// "619 unit files", "**`80`** E2E files", "415/415 Vitest unit test files", "79 independent 5-tier E2E & adversarial security files"
const FILE_COUNT_RE = new RegExp(
  String.raw`(?<![\w./-])(\d[\d,]*)(?:\s*\/\s*(\d[\d,]*))?[\`*]*((?:\s+(?:\d+-)?${WORD}){0,6}?)\s+files?\b`,
  "gi",
);
// "6,052 tests", "(`742` tests)", "4,941 passed", "1 skipped", "742/742 tests"
const CASE_COUNT_RE = /(?<![\w./-])(\d[\d,]*)(?:\s*\/\s*\d[\d,]*)?[`*]*\s+(?:unit\s+|E2E\s+)?(tests|passed|skipped)\b/gi;
// "7 bundled plugins", "All 7 bundled plugins", "7 opt-in bundled plugin packs", "7/7 bundled plugins"
const PLUGIN_COUNT_RE =
  /(?<![\w./-])(\d[\d,]*)(?:\s*\/\s*(\d[\d,]*))?[`*]*\s+(?:opt-in\s+)?(?:signed\s+)?bundled\s+plugin(?:s|\s+packs?)?\b/gi;

/**
 * Finds hand-typed test/plugin counts outside markers that contradict the live counts.
 * @param {string} docName
 * @param {string} markdown
 * @param {{ unit: number; e2e: number; plugins: number }} counts
 * @returns {string[]}
 */
export function findContradictingCounts(docName, markdown, counts) {
  const failures = [];
  const lines = markdown.replace(MARKER_RE, "§").split(/\r?\n/);
  lines.forEach((line, index) => {
    const where = `${docName}:${index + 1}`;
    for (const match of line.matchAll(FILE_COUNT_RE)) {
      const phrase = match[3] ?? "";
      const isE2e = /\bE2E\b/i.test(phrase);
      const isUnit = /\b(?:unit|Vitest)\b/i.test(phrase);
      if (!isE2e && !isUnit) continue;
      const key = isE2e ? "e2e" : "unit";
      const values = [match[1], match[2]].filter((raw) => raw !== undefined).map(parseCount);
      if (values.some((value) => value !== counts[key])) {
        failures.push(
          `${where}: "${match[0].trim()}" contradicts the live ${key} file count ${formatCount(counts[key])}; use <!-- counts:${key} --> in README.md`,
        );
      }
    }
    for (const match of line.matchAll(CASE_COUNT_RE)) {
      failures.push(
        `${where}: hand-typed test-case total "${match[0].trim()}" cannot be checked against the suites and drifts; state file counts via <!-- counts:unit --> / <!-- counts:e2e --> instead`,
      );
    }
    for (const match of line.matchAll(PLUGIN_COUNT_RE)) {
      const values = [match[1], match[2]].filter((raw) => raw !== undefined).map(parseCount);
      if (values.some((value) => value !== counts.plugins)) {
        failures.push(
          `${where}: "${match[0].trim()}" contradicts the live signed plugin count ${formatCount(counts.plugins)}; use <!-- counts:plugins -->`,
        );
      }
    }
  });
  return failures;
}

/**
 * Extracts repo paths cited in a Markdown document, with the line (and claim id) citing each.
 * @param {string} markdown
 * @param {Set<string>} repoDirs
 * @returns {Array<{ path: string; line: number; claimId: string | null }>}
 */
export function extractCitedRepoPaths(markdown, repoDirs) {
  /** @type {Array<{ path: string; line: number; claimId: string | null }>} */
  const out = [];
  const candidates = [];
  markdown.split(/\r?\n/).forEach((text, index) => {
    const claimId = /^\|\s*(CLM-\d+)\s*\|/.exec(text)?.[1] ?? null;
    for (const m of text.matchAll(/`([^`\r\n]+)`/g)) {
      candidates.push({ raw: (m[1] ?? "").trim().split(/[#:\s]/)[0] ?? "", line: index + 1, claimId });
    }
    for (const m of text.matchAll(/\[[^\]\r\n]+\]\(([^)\s]+)\)/g)) {
      const target = m[1] ?? "";
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // http:, https:, mailto:, file:, conversation:
      candidates.push({ raw: target.split("#")[0] ?? "", line: index + 1, claimId });
    }
  });
  for (const { raw, line, claimId } of candidates) {
    const cleaned = raw.replace(/^\.\//, "").replace(/[*,;()]+$/, "");
    if (!cleaned || /[*<>{}$~]/.test(cleaned) || cleaned.startsWith("/")) continue;
    if (cleaned.startsWith("../")) continue;
    if (!cleaned.includes("/")) {
      if (ROOT_FILE_RE.test(cleaned)) out.push({ path: cleaned, line, claimId });
      continue;
    }
    if (!/^[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@+-]+)*\/?$/.test(cleaned)) continue;
    const first = cleaned.split("/")[0] ?? "";
    if (NON_REPO_DIRS.has(first) || !repoDirs.has(first)) continue;
    out.push({ path: cleaned, line, claimId });
  }
  return out;
}

/**
 * Verifies every repo path cited in `docs/CLAIMS.md` exists.
 * @param {string} root
 * @returns {Promise<{ failures: string[]; checked: number }>}
 */
async function checkClaimsPaths(root) {
  const claimsPath = join(root, "docs", "CLAIMS.md");
  if (!existsSync(claimsPath)) {
    return { failures: ["Missing docs/CLAIMS.md"], checked: 0 };
  }
  const repoDirs = new Set(KNOWN_REPO_DIRS);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && !NON_REPO_DIRS.has(entry.name)) repoDirs.add(entry.name);
  }
  const cited = extractCitedRepoPaths(await readFile(claimsPath, "utf8"), repoDirs);
  const failures = [];
  const unique = new Set();
  for (const { path, line, claimId } of cited) {
    unique.add(path);
    if (!existsSync(join(root, path))) {
      failures.push(
        `docs/CLAIMS.md:${line}${claimId ? ` (${claimId})` : ""}: cited path does not exist: ${path}`,
      );
    }
  }
  return { failures, checked: unique.size };
}

/**
 * Runs the full documentation drift check.
 * @param {{ rootDir?: string; write?: boolean }} [options]
 */
export async function checkDocCounts(options = {}) {
  const root = resolve(options.rootDir ?? DEFAULT_REPO_ROOT);
  const counts = await computeLiveCounts(root);
  const failures = [];
  let wroteReadme = false;

  const readmePath = join(root, "README.md");
  if (!existsSync(readmePath)) {
    failures.push("Missing README.md");
  } else {
    let readme = await readFile(readmePath, "utf8");
    if (options.write === true) {
      const refreshed = applyCountMarkers(readme, counts);
      if (refreshed !== readme) {
        await writeFile(readmePath, refreshed, "utf8");
        readme = refreshed;
        wroteReadme = true;
      }
    }
    failures.push(...checkCountMarkers(readme, counts));
  }

  for (const doc of COUNT_SCANNED_DOCS) {
    const docPath = join(root, doc);
    if (!existsSync(docPath)) continue;
    failures.push(...findContradictingCounts(doc, await readFile(docPath, "utf8"), counts));
  }

  const claims = await checkClaimsPaths(root);
  failures.push(...claims.failures);

  return {
    ok: failures.length === 0,
    rootDir: root,
    counts,
    claimsPathsChecked: claims.checked,
    wroteReadme,
    failures,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const args = new Set(process.argv.slice(2));
  const report = await checkDocCounts({ write: args.has("--write") });
  if (args.has("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const { unit, e2e, plugins } = report.counts;
    console.log(
      `Doc counts: ${report.ok ? "PASS" : "FAIL"} (unit files ${formatCount(unit)}, E2E files ${formatCount(e2e)}, signed plugins ${formatCount(plugins)}; ${report.claimsPathsChecked} CLAIMS paths checked${report.wroteReadme ? "; README.md markers refreshed" : ""})`,
    );
    for (const failure of report.failures) {
      console.log(`  - ${failure}`);
    }
  }
  if (!report.ok) process.exitCode = 1;
}
