#!/usr/bin/env node
/**
 * Unified CI & Local Formal Verification Gate (`npm run verify:formal`).
 *
 * Runs all three real offline/pinned formal verification engines sequentially:
 *   1. Z3 SMT (`scripts/verify-formal-policy-z3.py`) — monotonic confinement + bounded CTL DAGs
 *   2. Quint (`scripts/verify-formal-quint.mjs`) — 4 executable state machines, >= 10,000 traces, 0 JVM
 *   3. Verus (`scripts/verify-verus-plugins.mjs`) — 3 wasm-plugins-v2 pure-Rust functional cores + attestation check
 */
import { spawnSync } from "node:child_process";
import console from "node:console";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function runStep(label, cmd, args) {
  console.log(`\n==> [verify:formal] ${label}`);
  const res = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    stdio: "inherit",
    env: process.env,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function hasPythonZ3() {
  const probe = spawnSync("python3", ["-c", "import z3"], {
    cwd: REPO_ROOT,
    stdio: "ignore",
  });
  return probe.status === 0;
}

const z3Script = join(REPO_ROOT, "scripts", "verify-formal-policy-z3.py");
const z3SubWorkerScript = join(REPO_ROOT, "formal", "z3_subworker_confinement.py");
if (hasPythonZ3()) {
  runStep("Z3 SMT cross-check (python3)", "python3", [z3Script]);
  runStep("Z3 SMT 11D sub-worker confinement theorems (python3)", "python3", [z3SubWorkerScript]);
} else {
  const uvProbe = spawnSync("uv", ["--version"], { stdio: "ignore" });
  if (uvProbe.status === 0) {
    runStep("Z3 SMT cross-check (uv --with z3-solver)", "uv", [
      "run",
      "--with",
      "z3-solver",
      "python3",
      z3Script,
    ]);
    runStep("Z3 SMT 11D sub-worker confinement theorems (uv --with z3-solver)", "uv", [
      "run",
      "--with",
      "z3-solver",
      "python3",
      z3SubWorkerScript,
    ]);
  } else {
    console.error(
      "FAIL: python3 z3 module not installed (install python3-z3 or uv). Z3 check is mandatory.",
    );
    process.exit(1);
  }
}

runStep("Quint executable state machines (>= 10,000 traces, pure JS)", process.execPath, [
  join(REPO_ROOT, "scripts", "verify-formal-quint.mjs"),
]);

runStep("Pinned Verus SMT proofs on wasm-plugins-v2 pure-Rust cores", process.execPath, [
  join(REPO_ROOT, "scripts", "verify-verus-plugins.mjs"),
]);

runStep("Committed Quint + Verus formal attestation SHA-256 cross-check", process.execPath, [
  join(REPO_ROOT, "scripts", "verify-verus-plugins.mjs"),
  "--verify-attestation",
]);

runStep(
  "Pinned Verus SMT proofs + Kani bounds + Lean 4 TAP spec pin on astra-vharness-kernel",
  process.execPath,
  [join(REPO_ROOT, "scripts", "verify-verus-vharness.mjs")],
);

runStep("Committed vHarness formal attestation SHA-256 cross-check", process.execPath, [
  join(REPO_ROOT, "scripts", "verify-verus-vharness.mjs"),
  "--verify-attestation",
]);

console.log("\nAll formal verification gates (Z3 + Quint + Verus plugins + Verus vHarness) PASSED.");
