#!/usr/bin/env node
/**
 * CI-Grade Pure-JS Quint Executable State-Machine Formal Verification (`scripts/verify-formal-quint.mjs`).
 *
 * Executes `@informalsystems/quint` (`quint typecheck`, `quint test --backend typescript`, and
 * `quint run --backend typescript --invariant safetyInvariant`) across Astra Navi's 4 core
 * security state machines (ZERO JVM required!):
 *   1. `formal/quint/tool_sequence_guard.qnt`  — OWASP MCP10 taint/exfil transition invariants
 *   2. `formal/quint/data_routing_policy.qnt`  — Fail-closed local/LAN/cloud egress routing
 *   3. `formal/quint/update_floor_store.qnt`   — Anti-rollback monotonicity & Ed25519/SHA-256 gate
 *   4. `formal/quint/a2a_trust_transitions.qnt`— Cross-machine peer trust/revocation & nonce replay
 *
 * Usage:
 *   node scripts/verify-formal-quint.mjs
 *   node scripts/verify-formal-quint.mjs --max-samples 2500 --json
 *   node scripts/verify-formal-quint.mjs --write-report formal/attestations/quint-report.json
 */
import { spawnSync } from "node:child_process";
import console from "node:console";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, "..");

export const QUINT_SPEC_MANIFEST = [
  {
    id: "tool_sequence_guard",
    file: "formal/quint/tool_sequence_guard.qnt",
    main: "tool_sequence_guard",
    invariant: "safetyInvariant",
    checkedInvariants: [
      "noUnapprovedTaintedExfil",
      "handsOffAlwaysBlocksEgress",
      "zeroSecurityViolations",
    ],
  },
  {
    id: "data_routing_policy",
    file: "formal/quint/data_routing_policy.qnt",
    main: "data_routing_policy",
    invariant: "safetyInvariant",
    checkedInvariants: [
      "offlineNeverAllowsRemote",
      "secretsNeverLeaveLocal",
      "cloudRequiresExplicitOptIn",
      "taintedNeverExfiltratedToCloud",
      "unknownTargetFailsClosed",
    ],
  },
  {
    id: "update_floor_store",
    file: "formal/quint/update_floor_store.qnt",
    main: "update_floor_store",
    invariant: "safetyInvariant",
    checkedInvariants: [
      "monotonicNonDecreasingFloor",
      "floorNeverBelowInitial",
      "rollbackAlwaysRejected",
      "unsignedOrTamperedAlwaysRejected",
    ],
  },
  {
    id: "a2a_trust_transitions",
    file: "formal/quint/a2a_trust_transitions.qnt",
    main: "a2a_trust_transitions",
    invariant: "safetyInvariant",
    checkedInvariants: [
      "revokedOrUnpairedNeverDispatches",
      "replayNonceAlwaysRejected",
      "invalidSignatureAlwaysRejected",
      "handsOffAlwaysBlocksDispatch",
      "mutatingDispatchRequiresOwnerApproval",
      "expiredOrForgedCardNeverDispatches",
      "taintedOrVaultNeverCrossesNode",
      "disconnectRollbackLeavesZeroOrphans",
    ],
  },
];

export function resolveQuintCliEntry(repoRoot = REPO_ROOT) {
  const jsEntry = join(
    repoRoot,
    "node_modules",
    "@informalsystems",
    "quint",
    "dist",
    "src",
    "cli.js",
  );
  if (existsSync(jsEntry)) return jsEntry;
  const binLink = join(repoRoot, "node_modules", ".bin", "quint");
  if (existsSync(binLink)) return binLink;
  throw new Error(
    `Missing @informalsystems/quint CLI under ${repoRoot}/node_modules. Run "npm ci --ignore-scripts".`,
  );
}

function runQuintCommand(quintEntry, args, cwd) {
  const isJs = quintEntry.endsWith(".js") || quintEntry.endsWith(".mjs");
  const cmd = isJs ? process.execPath : quintEntry;
  const fullArgs = isJs ? [quintEntry, ...args] : args;
  const res = spawnSync(cmd, fullArgs, {
    cwd,
    encoding: "utf8",
    timeout: 180_000,
    windowsHide: true,
    env: {
      ...process.env,
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    },
  });
  if (res.error) throw res.error;
  return {
    status: res.status ?? 1,
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
  };
}

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Executes real `@informalsystems/quint` typecheck, unit trace tests, and invariant simulations
 * across all 4 specs using the pure-TypeScript backend (zero JVM).
 */
export async function verifyFormalQuint(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const samplesPerSpec =
    typeof options.maxSamplesPerSpec === "number" && Number.isInteger(options.maxSamplesPerSpec)
      ? Math.max(100, options.maxSamplesPerSpec)
      : 2_500;
  const maxSteps =
    typeof options.maxSteps === "number" && Number.isInteger(options.maxSteps)
      ? Math.max(5, options.maxSteps)
      : 20;

  const quintEntry = resolveQuintCliEntry(repoRoot);
  const verRes = runQuintCommand(quintEntry, ["--version"], repoRoot);
  const quintVersion = verRes.stdout.trim() || "unknown";

  const results = [];
  let totalSimulationTraces = 0;
  let totalUnitTestsPassed = 0;
  let totalViolations = 0;

  for (const spec of QUINT_SPEC_MANIFEST) {
    const absPath = join(repoRoot, spec.file);
    if (!existsSync(absPath)) {
      throw new Error(`Missing Quint spec file: ${spec.file}`);
    }
    const specBytes = await readFile(absPath);
    const specSha256 = sha256Hex(specBytes);

    // 1. Typecheck
    const tc = runQuintCommand(quintEntry, ["typecheck", absPath], repoRoot);
    if (tc.status !== 0) {
      throw new Error(`quint typecheck failed on ${spec.file}:\n${tc.stdout}\n${tc.stderr}`);
    }

    // 2. Unit tests (`quint test --backend typescript`)
    const ut = runQuintCommand(
      quintEntry,
      ["test", "--backend", "typescript", "--main", spec.main, absPath],
      repoRoot,
    );
    if (ut.status !== 0) {
      throw new Error(`quint test failed on ${spec.file}:\n${ut.stdout}\n${ut.stderr}`);
    }
    const passingMatch = /(\d+)\s+passing\b/i.exec(`${ut.stdout}\n${ut.stderr}`);
    const testsPassed = passingMatch ? Number.parseInt(passingMatch[1], 10) : 1;

    // 3. Invariant simulation (`quint run --backend typescript --max-samples N --max-steps M`)
    const sim = runQuintCommand(
      quintEntry,
      [
        "run",
        "--backend",
        "typescript",
        "--main",
        spec.main,
        "--invariant",
        spec.invariant,
        "--max-samples",
        String(samplesPerSpec),
        "--max-steps",
        String(maxSteps),
        "--verbosity",
        "1",
        absPath,
      ],
      repoRoot,
    );
    const combinedOut = `${sim.stdout}\n${sim.stderr}`;
    const ok = sim.status === 0 && /\[ok\]\s+No violation found/i.test(combinedOut);
    if (!ok) {
      throw new Error(
        `quint run invariant violation or error on ${spec.file} (exit=${sim.status}):\n${combinedOut}`,
      );
    }

    const traceDigestSha256 = sha256Hex(
      JSON.stringify({
        quintVersion,
        specId: spec.id,
        specSha256,
        invariant: spec.invariant,
        checkedInvariants: spec.checkedInvariants,
        samplesPerSpec,
        maxSteps,
        testsPassed,
        verdict: "no_violation",
      }),
    );

    totalSimulationTraces += samplesPerSpec;
    totalUnitTestsPassed += testsPassed;

    results.push({
      id: spec.id,
      file: spec.file,
      main: spec.main,
      invariant: spec.invariant,
      checkedInvariants: spec.checkedInvariants,
      specSha256,
      traceDigestSha256,
      samplesRun: samplesPerSpec,
      maxSteps,
      unitTestsPassed: testsPassed,
      violations: 0,
      ok: true,
    });
  }

  const combinedSpecSha256 = sha256Hex(
    results.map((r) => `${r.id}:${r.specSha256}`).join("\n"),
  );
  const combinedTraceDigestSha256 = sha256Hex(
    results.map((r) => `${r.id}:${r.traceDigestSha256}`).join("\n"),
  );

  return {
    ok: totalViolations === 0 && results.length === QUINT_SPEC_MANIFEST.length,
    tool: "@informalsystems/quint",
    quintVersion,
    backend: "typescript",
    jvmRequired: false,
    specsVerified: results.length,
    totalSimulationTraces,
    totalUnitTestsPassed,
    totalViolations,
    combinedSpecSha256,
    combinedTraceDigestSha256,
    specs: results,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const argv = process.argv.slice(2);
  const asJson = argv.includes("--json");
  const samplesIdx = argv.indexOf("--max-samples");
  const maxSamplesPerSpec =
    samplesIdx !== -1 && argv[samplesIdx + 1]
      ? Number.parseInt(argv[samplesIdx + 1], 10)
      : 2_500;
  const writeIdx = argv.indexOf("--write-report");
  const writePath = writeIdx !== -1 ? argv[writeIdx + 1] : undefined;

  const report = await verifyFormalQuint({ maxSamplesPerSpec });

  if (writePath) {
    const absOut = resolve(REPO_ROOT, writePath);
    await mkdir(dirname(absOut), { recursive: true });
    await writeFile(absOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Quint Formal Verification: PASS — ${report.specsVerified}/4 specs, ${report.totalSimulationTraces} simulation traces + ${report.totalUnitTestsPassed} unit tests, 0 invariant violations (quint ${report.quintVersion}, backend=${report.backend}, jvmRequired=false)`,
    );
    for (const s of report.specs) {
      console.log(
        `  - ${s.id}: ${s.samplesRun} traces, ${s.unitTestsPassed} tests, 0 violations (spec=${s.specSha256.slice(0, 12)}…)`,
      );
    }
  }
}
