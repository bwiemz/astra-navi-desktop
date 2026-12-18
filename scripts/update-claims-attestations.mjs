#!/usr/bin/env node
/**
 * 4-Tier Signed `docs/CLAIMS.md` Attestation Manager & `stale_attestation` Verifier.
 *
 * Indexes every `CLM-XX` row in `docs/CLAIMS.md` inside `docs/claims-attestations.json` with:
 * - `tier`: `"A"` (live GPU/E2E/adversarial proof), `"B"` (daemon/IPC/integration),
 *   `"C"` (core/unit), `"D"` (downgraded/removed/doc-scoped)
 * - `attestedCommit`: git commit SHA at attestation time
 * - `attestedAt`: ISO-8601 timestamp
 * - `rowDigest`: SHA-256 of the exact `CLM-XX` Markdown row
 * - `citedFiles`: exact SHA-256 digests of every regular repo file cited in that row
 *   (excluding `docs/CLAIMS.md` and `docs/claims-attestations.json` to prevent circular hashing)
 * - `attestationDigest`: canonical SHA-256 over the claim attestation entry
 *
 * Usage:
 *   node scripts/update-claims-attestations.mjs                  # refresh stale/missing claims
 *   node scripts/update-claims-attestations.mjs --force          # re-stamp all claims
 *   node scripts/update-claims-attestations.mjs --claim CLM-132  # refresh specific claim(s)
 *   node scripts/update-claims-attestations.mjs --check [--json] # verify zero stale attestations
 */
import { execFileSync } from "node:child_process";
import console from "node:console";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { extractCitedRepoPaths } from "./check-doc-counts.mjs";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const ALLOWED_ATTESTATION_TIERS = Object.freeze(["A", "B", "C", "D"]);

const EXCLUDED_SELF_PATHS = new Set(["docs/CLAIMS.md", "docs/claims-attestations.json"]);
const NON_REPO_DIRS = new Set(["node_modules", "out", "dist", ".git"]);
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

/** @param {unknown} value */
function sortCanonical(value) {
  if (Array.isArray(value)) return value.map(sortCanonical);
  if (typeof value === "object" && value !== null) {
    const out = {};
    for (const k of Object.keys(value).sort((a, b) => a.localeCompare(b))) {
      if (value[k] !== undefined) out[k] = sortCanonical(value[k]);
    }
    return out;
  }
  return value;
}

/** @param {string} text */
function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** @param {string} filePath */
export async function computeFileSha256(filePath) {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

/** @param {Record<string, unknown>} entry */
export function computeAttestationDigest(entry) {
  const copy = { ...entry };
  delete copy.attestationDigest;
  return sha256Text(JSON.stringify(sortCanonical(copy)));
}

/** @param {string} root */
function resolveGitHeadCommit(root) {
  try {
    const out = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (/^[a-f0-9]{40}$/i.test(out)) return out.toLowerCase();
  } catch {
    // Non-git fixture repo fallback.
  }
  return "0000000000000000000000000000000000000000";
}

/**
 * Parses all `CLM-XX` table rows from `docs/CLAIMS.md`.
 * @param {string} markdown
 * @param {Set<string>} repoDirs
 */
export function parseClaimsRowsForAttestation(markdown, repoDirs) {
  const citedAll = extractCitedRepoPaths(markdown, repoDirs);
  /** @type {Map<string, Set<string>>} */
  const citedByClaim = new Map();
  for (const item of citedAll) {
    if (!item.claimId) continue;
    if (EXCLUDED_SELF_PATHS.has(item.path)) continue;
    let set = citedByClaim.get(item.claimId);
    if (!set) {
      set = new Set();
      citedByClaim.set(item.claimId, set);
    }
    set.add(item.path);
  }

  const rows = [];
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed.startsWith("|")) continue;
    if (/^\|\s*Claim ID\s*\|/i.test(trimmed)) continue;
    if (/^\|\s*[-: ]+\|/.test(trimmed)) continue;
    const cells = trimmed
      .slice(1, trimmed.endsWith("|") ? -1 : undefined)
      .split(/(?<!\\)\|/)
      .map((c) => c.replaceAll("\\|", "|").trim());
    if (cells.length !== 6) continue;
    const claimId = cells[0] ?? "";
    if (!/^CLM-\d{2,}$/.test(claimId)) continue;
    rows.push({
      claimId,
      line: i + 1,
      rawLine: trimmed,
      rowDigest: sha256Text(trimmed),
      source: cells[1] ?? "",
      summary: cells[2] ?? "",
      codeLocations: cells[3] ?? "",
      provingTests: cells[4] ?? "",
      status: cells[5] ?? "",
      citedPaths: [...(citedByClaim.get(claimId) ?? new Set())].sort((a, b) => a.localeCompare(b)),
    });
  }
  return rows;
}

/**
 * Deterministically classifies a claim row into 4-tier evidence levels (`A` | `B` | `C` | `D`).
 * @param {{ status: string; citedPaths: string[] }} row
 * @returns {"A" | "B" | "C" | "D"}
 */
export function classifyClaimTier(row) {
  if (row.status !== "verified") return "D";
  const paths = row.citedPaths;
  const hasTierAProof = paths.some(
    (p) =>
      p === "evals/results/BENCHMARKS.md" ||
      p.startsWith("tests/e2e/") ||
      p === "evals/fuzz.ts" ||
      p === "scripts/eval-heldout-attacks.ts" ||
      p === "scripts/verify-formal-policy-z3.py" ||
      p === "scripts/live-roadmap-demo.ts" ||
      p === "scripts/skydive-comparison-demo.ts" ||
      p === "scripts/run-shadow-ifc-baseline.ts",
  );
  if (hasTierAProof) return "A";

  const hasTierBIntegration = paths.some(
    (p) =>
      p.startsWith("src/daemon/") ||
      p.startsWith("src/main/") ||
      p.startsWith("src/cli/") ||
      p.startsWith("browser-bridge/") ||
      p.startsWith("hands/") ||
      p.startsWith("plugins/") ||
      p.startsWith("phone-app/") ||
      p.startsWith("ios-app/") ||
      p.startsWith("wear-app/") ||
      p.startsWith("station-client-core/") ||
      p.startsWith("xr-app/"),
  );
  if (hasTierBIntegration) return "B";

  const hasTestRef = paths.some((p) => p.startsWith("tests/") || p.startsWith("evals/"));
  return hasTestRef ? "C" : "D";
}

/** @param {string} root */
async function collectRepoDirs(root) {
  const dirs = new Set(KNOWN_REPO_DIRS);
  if (existsSync(root)) {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory() && !NON_REPO_DIRS.has(entry.name)) {
        dirs.add(entry.name);
      }
    }
  }
  return dirs;
}

/**
 * Builds or refreshes the `docs/claims-attestations.json` document from `docs/CLAIMS.md`.
 * @param {{ rootDir?: string; onlyClaims?: readonly string[]; force?: boolean; attestedCommit?: string; attestedAt?: string }} [options]
 */
export async function buildClaimsAttestations(options = {}) {
  const root = resolve(options.rootDir ?? DEFAULT_REPO_ROOT);
  const claimsPath = join(root, "docs", "CLAIMS.md");
  const attPath = join(root, "docs", "claims-attestations.json");

  if (!existsSync(claimsPath)) {
    throw new Error(`Missing docs/CLAIMS.md under ${root}`);
  }

  let existingClaims = {};
  if (existsSync(attPath) && options.force !== true) {
    try {
      const parsed = JSON.parse(await readFile(attPath, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.claims && typeof parsed.claims === "object") {
        existingClaims = parsed.claims;
      }
    } catch {
      existingClaims = {};
    }
  }

  const repoDirs = await collectRepoDirs(root);
  const rows = parseClaimsRowsForAttestation(await readFile(claimsPath, "utf8"), repoDirs);
  const headCommit = options.attestedCommit ?? resolveGitHeadCommit(root);
  const nowIso = options.attestedAt ?? new Date().toISOString();
  const onlySet =
    options.onlyClaims && options.onlyClaims.length > 0 ? new Set(options.onlyClaims) : null;

  /** @type {Map<string, string>} */
  const hashCache = new Map();
  const hashFile = async (relPath) => {
    const cached = hashCache.get(relPath);
    if (cached !== undefined) return cached;
    const full = join(root, relPath);
    if (!existsSync(full)) return null;
    try {
      if (!statSync(full).isFile()) return null;
    } catch {
      return null;
    }
    const digest = await computeFileSha256(full);
    hashCache.set(relPath, digest);
    return digest;
  };

  /** @type {Record<string, Record<string, unknown>>} */
  const claims = {};
  let updatedCount = 0;

  for (const row of rows) {
    const prev = existingClaims[row.claimId];
    if (onlySet && !onlySet.has(row.claimId) && prev && typeof prev === "object") {
      claims[row.claimId] = prev;
      continue;
    }

    /** @type {Record<string, string>} */
    const citedFiles = {};
    for (const relPath of row.citedPaths) {
      const digest = await hashFile(relPath);
      if (digest !== null) {
        citedFiles[relPath] = digest;
      }
    }

    const tier =
      prev &&
      typeof prev === "object" &&
      typeof prev.tier === "string" &&
      ALLOWED_ATTESTATION_TIERS.includes(prev.tier) &&
      options.force !== true
        ? prev.tier
        : classifyClaimTier(row);

    const unchanged =
      options.force !== true &&
      prev &&
      typeof prev === "object" &&
      prev.status === row.status &&
      prev.tier === tier &&
      prev.rowDigest === row.rowDigest &&
      JSON.stringify(sortCanonical(prev.citedFiles ?? {})) ===
        JSON.stringify(sortCanonical(citedFiles)) &&
      typeof prev.attestationDigest === "string" &&
      prev.attestationDigest === computeAttestationDigest(prev);

    if (unchanged) {
      claims[row.claimId] = prev;
      continue;
    }

    const unsignedEntry = {
      claimId: row.claimId,
      tier,
      status: row.status,
      attestedCommit: headCommit,
      attestedAt: nowIso,
      rowDigest: row.rowDigest,
      citedFiles,
    };
    claims[row.claimId] = {
      ...unsignedEntry,
      attestationDigest: computeAttestationDigest(unsignedEntry),
    };
    updatedCount += 1;
  }

  const tierCounts = { A: 0, B: 0, C: 0, D: 0 };
  for (const entry of Object.values(claims)) {
    const t = String(entry.tier);
    if (t === "A" || t === "B" || t === "C" || t === "D") tierCounts[t] += 1;
  }

  return {
    document: {
      schemaVersion: 1,
      generatedAt: nowIso,
      attestedCommit: headCommit,
      tierCounts,
      claims,
    },
    totalClaims: rows.length,
    updatedCount,
    uniqueFilesHashed: hashCache.size,
  };
}

/**
 * Verifies every `CLM-XX` row in `docs/CLAIMS.md` against `docs/claims-attestations.json`
 * and emits structured `stale_attestation` findings whenever a cited file or row changed.
 *
 * Backward-compatible with synthetic fixture repos lacking both `docs/CLAIMS.md` and
 * `docs/claims-attestations.json`.
 * @param {{ rootDir?: string }} [options]
 */
export async function verifyClaimsAttestations(options = {}) {
  const root = resolve(options.rootDir ?? DEFAULT_REPO_ROOT);
  const claimsPath = join(root, "docs", "CLAIMS.md");
  const attPath = join(root, "docs", "claims-attestations.json");

  if (!existsSync(claimsPath) && !existsSync(attPath)) {
    return {
      ok: true,
      skipped: true,
      checkedClaims: 0,
      checkedFiles: 0,
      findings: [],
      failures: [],
      detail: "Skipped: rootDir has neither docs/CLAIMS.md nor docs/claims-attestations.json",
    };
  }

  /** @type {Array<{ code: "stale_attestation"; claimId: string; tier: string; reason: string; filePath?: string; expectedSha256?: string; actualSha256?: string }>} */
  const findings = [];
  /** @type {string[]} */
  const failures = [];

  if (!existsSync(claimsPath)) {
    findings.push({
      code: "stale_attestation",
      claimId: "GLOBAL",
      tier: "D",
      reason: "docs/claims-attestations.json exists but docs/CLAIMS.md is missing.",
    });
    failures.push("stale_attestation [GLOBAL]: docs/CLAIMS.md is missing.");
    return {
      ok: false,
      skipped: false,
      checkedClaims: 0,
      checkedFiles: 0,
      findings,
      failures,
      detail: failures.join("; "),
    };
  }

  if (!existsSync(attPath)) {
    findings.push({
      code: "stale_attestation",
      claimId: "GLOBAL",
      tier: "D",
      reason:
        "Missing docs/claims-attestations.json (run `node scripts/update-claims-attestations.mjs`).",
    });
    failures.push("stale_attestation [GLOBAL]: Missing docs/claims-attestations.json.");
    return {
      ok: false,
      skipped: false,
      checkedClaims: 0,
      checkedFiles: 0,
      findings,
      failures,
      detail: failures.join("; "),
    };
  }

  let attDoc;
  try {
    attDoc = JSON.parse(await readFile(attPath, "utf8"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    findings.push({
      code: "stale_attestation",
      claimId: "GLOBAL",
      tier: "D",
      reason: `Malformed docs/claims-attestations.json: ${msg}`,
    });
    failures.push(`stale_attestation [GLOBAL]: Malformed docs/claims-attestations.json (${msg})`);
    return {
      ok: false,
      skipped: false,
      checkedClaims: 0,
      checkedFiles: 0,
      findings,
      failures,
      detail: failures.join("; "),
    };
  }

  if (!attDoc || attDoc.schemaVersion !== 1 || typeof attDoc.claims !== "object" || !attDoc.claims) {
    findings.push({
      code: "stale_attestation",
      claimId: "GLOBAL",
      tier: "D",
      reason: "Invalid docs/claims-attestations.json schema (expected schemaVersion: 1 and claims map).",
    });
    failures.push("stale_attestation [GLOBAL]: Invalid docs/claims-attestations.json schema.");
    return {
      ok: false,
      skipped: false,
      checkedClaims: 0,
      checkedFiles: 0,
      findings,
      failures,
      detail: failures.join("; "),
    };
  }

  const repoDirs = await collectRepoDirs(root);
  const rows = parseClaimsRowsForAttestation(await readFile(claimsPath, "utf8"), repoDirs);
  /** @type {Map<string, string | null>} */
  const hashCache = new Map();
  const hashFile = async (relPath) => {
    if (hashCache.has(relPath)) return hashCache.get(relPath) ?? null;
    const full = join(root, relPath);
    if (!existsSync(full)) {
      hashCache.set(relPath, null);
      return null;
    }
    try {
      if (!statSync(full).isFile()) {
        hashCache.set(relPath, null);
        return null;
      }
    } catch {
      hashCache.set(relPath, null);
      return null;
    }
    const digest = await computeFileSha256(full);
    hashCache.set(relPath, digest);
    return digest;
  };

  const rowIds = new Set();
  for (const row of rows) {
    rowIds.add(row.claimId);
    const entry = attDoc.claims[row.claimId];
    if (!entry || typeof entry !== "object") {
      const reason = `Missing attestation entry for ${row.claimId} in docs/claims-attestations.json.`;
      findings.push({ code: "stale_attestation", claimId: row.claimId, tier: classifyClaimTier(row), reason });
      failures.push(`stale_attestation [${row.claimId}]: ${reason}`);
      continue;
    }

    const tier = typeof entry.tier === "string" ? entry.tier : "?";
    if (!ALLOWED_ATTESTATION_TIERS.includes(tier)) {
      const reason = `Invalid tier "${tier}" (allowed: A, B, C, D).`;
      findings.push({ code: "stale_attestation", claimId: row.claimId, tier, reason });
      failures.push(`stale_attestation [${row.claimId}]: ${reason}`);
    }
    if (typeof entry.attestedCommit !== "string" || !/^[a-f0-9]{40}$/i.test(entry.attestedCommit)) {
      const reason = `Invalid attestedCommit "${String(entry.attestedCommit)}".`;
      findings.push({ code: "stale_attestation", claimId: row.claimId, tier, reason });
      failures.push(`stale_attestation [${row.claimId}]: ${reason}`);
    }
    if (typeof entry.attestedAt !== "string" || entry.attestedAt.trim().length === 0) {
      const reason = "Missing attestedAt timestamp.";
      findings.push({ code: "stale_attestation", claimId: row.claimId, tier, reason });
      failures.push(`stale_attestation [${row.claimId}]: ${reason}`);
    }
    if (
      typeof entry.attestationDigest !== "string" ||
      entry.attestationDigest !== computeAttestationDigest(entry)
    ) {
      const reason = "Attestation entry digest mismatch (tampered or out of sync).";
      findings.push({ code: "stale_attestation", claimId: row.claimId, tier, reason });
      failures.push(`stale_attestation [${row.claimId}]: ${reason}`);
    }
    if (entry.rowDigest !== row.rowDigest || entry.status !== row.status) {
      const reason = `CLAIMS.md row changed since last attestation (status=${row.status}).`;
      findings.push({ code: "stale_attestation", claimId: row.claimId, tier, reason });
      failures.push(`stale_attestation [${row.claimId}]: ${reason}`);
    }

    const attestedFiles =
      entry.citedFiles && typeof entry.citedFiles === "object" ? entry.citedFiles : {};

    /** @type {Set<string>} */
    const liveRegularFiles = new Set();
    for (const relPath of row.citedPaths) {
      const actualSha = await hashFile(relPath);
      if (actualSha === null) continue;
      liveRegularFiles.add(relPath);
      const expectedSha = attestedFiles[relPath];
      if (typeof expectedSha !== "string") {
        const reason = `Newly cited file "${relPath}" is missing from attestation digest map.`;
        findings.push({
          code: "stale_attestation",
          claimId: row.claimId,
          tier,
          reason,
          filePath: relPath,
          actualSha256: actualSha,
        });
        failures.push(`stale_attestation [${row.claimId}]: ${reason}`);
      } else if (expectedSha.toLowerCase() !== actualSha.toLowerCase()) {
        const reason = `Cited file "${relPath}" changed since last attestation.`;
        findings.push({
          code: "stale_attestation",
          claimId: row.claimId,
          tier,
          reason,
          filePath: relPath,
          expectedSha256: expectedSha,
          actualSha256: actualSha,
        });
        failures.push(`stale_attestation [${row.claimId}]: ${reason}`);
      }
    }

    for (const oldPath of Object.keys(attestedFiles)) {
      if (!liveRegularFiles.has(oldPath)) {
        const reason = `Attested file "${oldPath}" is no longer cited or missing on disk.`;
        findings.push({
          code: "stale_attestation",
          claimId: row.claimId,
          tier,
          reason,
          filePath: oldPath,
        });
        failures.push(`stale_attestation [${row.claimId}]: ${reason}`);
      }
    }
  }

  for (const staleClaimId of Object.keys(attDoc.claims)) {
    if (!rowIds.has(staleClaimId)) {
      const reason = `Orphan attestation entry "${staleClaimId}" no longer exists in docs/CLAIMS.md.`;
      findings.push({ code: "stale_attestation", claimId: staleClaimId, tier: "D", reason });
      failures.push(`stale_attestation [${staleClaimId}]: ${reason}`);
    }
  }

  const checkedFiles = [...hashCache.values()].filter((v) => v !== null).length;
  return {
    ok: findings.length === 0,
    skipped: false,
    checkedClaims: rows.length,
    checkedFiles,
    findings,
    failures,
    detail:
      findings.length === 0
        ? `${rows.length}/${rows.length} CLAIMS.md rows fresh (${checkedFiles} unique cited files verified, 0 stale_attestation findings)`
        : `${findings.length} stale_attestation finding(s) across ${rows.length} CLAIMS.md rows: ${failures.slice(0, 5).join("; ")}`,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const argv = process.argv.slice(2);
  const asJson = argv.includes("--json");
  const checkOnly = argv.includes("--check");
  const force = argv.includes("--force");
  const onlyClaims = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--claim" && argv[i + 1]) {
      onlyClaims.push(argv[i + 1]);
      i += 1;
    }
  }

  if (checkOnly) {
    const report = await verifyClaimsAttestations();
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Claims Attestation Check: ${report.ok ? "PASS" : "FAIL"} — ${report.detail}`);
      for (const f of report.findings.slice(0, 20)) {
        console.error(`  - [${f.code}] ${f.claimId} (Tier ${f.tier}): ${f.reason}`);
      }
    }
    if (!report.ok) process.exitCode = 1;
  } else {
    const built = await buildClaimsAttestations({ onlyClaims, force });
    const outPath = join(DEFAULT_REPO_ROOT, "docs", "claims-attestations.json");
    await writeFile(outPath, `${JSON.stringify(built.document, null, 2)}\n`, "utf8");
    const verified = await verifyClaimsAttestations();
    if (asJson) {
      console.log(JSON.stringify({ updatedCount: built.updatedCount, verified }, null, 2));
    } else {
      console.log(
        `Updated docs/claims-attestations.json (${built.totalClaims} claims indexed, ${built.updatedCount} refreshed, ${built.uniqueFilesHashed} unique files hashed; tiers A=${built.document.tierCounts.A}, B=${built.document.tierCounts.B}, C=${built.document.tierCounts.C}, D=${built.document.tierCounts.D}).`,
      );
      console.log(`Verification: ${verified.ok ? "PASS" : "FAIL"} — ${verified.detail}`);
    }
    if (!verified.ok) process.exitCode = 1;
  }
}
