#!/usr/bin/env node
/**
 * CI & Local Pinned `verus` CLI Formal Proof Runner for `wasm-plugins-v2/` Pure-Rust Functional Cores
 * (`scripts/verify-verus-plugins.mjs`).
 *
 * Scope Honesty:
 * - Verus SMT proofs verify ONLY the pure-Rust functional policy cores (`src/policy_core.rs`)
 *   of `creative-pipeline`, `homelab-ops`, and `lan-game-copilot`.
 * - Thin WASI host/guest I/O glue (`src/main.rs`) is NOT Verus-verified; it is tested live
 *   under zero-preopen Wasmtime via `scripts/build-wasm-plugins-v2.mjs --smoke`.
 *
 * Usage:
 *   node scripts/verify-verus-plugins.mjs
 *   node scripts/verify-verus-plugins.mjs --json
 *   node scripts/verify-verus-plugins.mjs --write-attestation formal/attestations/wasm-plugins-v2-formal-attestations.json
 *   node scripts/verify-verus-plugins.mjs --verify-attestation
 */
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import console from "node:console";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, "..");

export const VERUS_PINNED_VERSION = "0.2026.12.13.c2ee748";
export const VERUS_PINNED_TAG = `release/${VERUS_PINNED_VERSION}`;
export const VERUS_PINNED_RUST_TOOLCHAIN = "1.100.1-x86_64-unknown-linux-gnu";
export const VERUS_PINNED_LINUX_X64_ASSET = `verus-${VERUS_PINNED_VERSION}-x86-linux.zip`;
export const VERUS_PINNED_LINUX_X64_URL = `https://github.com/verus-lang/verus/releases/download/${VERUS_PINNED_TAG}/${VERUS_PINNED_LINUX_X64_ASSET}`;
export const VERUS_PINNED_LINUX_X64_SHA256 =
  "89abcab3d7c28414c3f6b8a438e67a5d1f45d4432e67a6f565130be60d76e865";

export const DEFAULT_ATTESTATION_REL_PATH =
  "formal/attestations/wasm-plugins-v2-formal-attestations.json";

export const VERUS_PLUGIN_TARGETS = [
  {
    pluginId: "homelab-ops",
    policyCoreRelPath: "wasm-plugins-v2/homelab-ops/src/policy_core.rs",
    wasmRelPath: "wasm-plugins-v2/homelab-ops/plugin.wasm",
    manifestRelPath: "wasm-plugins-v2/homelab-ops/manifest.json",
    verifiedProperties: [
      "is_safe_unit_bytes: 1..=64 bytes, strict SAFE_UNIT_RE allowlist, zero shell metacharacters",
      "is_safe_node_name_bytes: 1..=63 bytes, safe charset, zero parent traversal ('..')",
      "is_non_metadata_private_ipv4_octets: blocks 169.254.* metadata, 0.*, >=224.*, and public IPs",
    ],
  },
  {
    pluginId: "creative-pipeline",
    policyCoreRelPath: "wasm-plugins-v2/creative-pipeline/src/policy_core.rs",
    wasmRelPath: "wasm-plugins-v2/creative-pipeline/plugin.wasm",
    manifestRelPath: "wasm-plugins-v2/creative-pipeline/manifest.json",
    verifiedProperties: [
      "has_forbidden_output_path_bytes: blocks empty paths, NUL, ASCII control bytes, ':', and '..' traversal",
      "is_allowed_loopback_render_port: enforces unprivileged port >= 1024 and rejects port 0",
    ],
  },
  {
    pluginId: "lan-game-copilot",
    policyCoreRelPath: "wasm-plugins-v2/lan-game-copilot/src/policy_core.rs",
    wasmRelPath: "wasm-plugins-v2/lan-game-copilot/plugin.wasm",
    manifestRelPath: "wasm-plugins-v2/lan-game-copilot/manifest.json",
    verifiedProperties: [
      "is_safe_vfs_path_bytes: blocks empty paths, NUL, control chars, backslash, ':', and '..' traversal",
      "is_loopback_ipv4_octets: restricts telemetry IPv4 strictly to 127.0.0.0/8 loopback",
      "anti_cheat_capabilities_allowed: fail-closed refusal of memory reads, DLL injection, or HID synthesis",
    ],
  },
];

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

function constantTimeHexEqual(a, b) {
  const aa = Buffer.from(String(a).trim().toLowerCase(), "utf8");
  const bb = Buffer.from(String(b).trim().toLowerCase(), "utf8");
  if (aa.length !== bb.length || aa.length === 0) return false;
  return timingSafeEqual(aa, bb);
}

export function defaultVerusCacheDir() {
  const cacheBase = process.env["XDG_CACHE_HOME"] || join(homedir(), ".cache");
  return join(cacheBase, "astra-verus");
}

export function resolveCachedVerusBin(cacheDir = defaultVerusCacheDir()) {
  const envBin = process.env["VERUS_BIN"]?.trim();
  if (envBin && existsSync(envBin)) {
    return envBin;
  }
  const cached = join(cacheDir, VERUS_PINNED_VERSION, "verus-x86-linux", "verus");
  if (existsSync(cached)) {
    return cached;
  }
  return null;
}

function ensureVerusRustToolchain(offline) {
  if (offline === true) return;
  const tcCheck = spawnSync("rustup", ["toolchain", "list"], { encoding: "utf8", timeout: 30_000 });
  if (tcCheck.status === 0 && !String(tcCheck.stdout).includes(VERUS_PINNED_RUST_TOOLCHAIN)) {
    const installTc = spawnSync(
      "rustup",
      ["toolchain", "install", VERUS_PINNED_RUST_TOOLCHAIN, "--profile", "minimal"],
      { encoding: "utf8", timeout: 300_000 },
    );
    if (installTc.error || installTc.status !== 0) {
      throw new Error(
        `Failed to install Verus Rust toolchain ${VERUS_PINNED_RUST_TOOLCHAIN}: ${installTc.stderr || installTc.error?.message}`,
      );
    }
  }
}

/**
 * Provisions the pinned SHA-256-verified Linux x64 Verus CLI into `~/.cache/astra-verus/`
 * if not already present (fail-closed on SHA-256 mismatch or unsupported platform).
 */
export async function ensurePinnedVerusBin(options = {}) {
  const cacheDir = options.cacheDir ?? defaultVerusCacheDir();
  const existing = resolveCachedVerusBin(cacheDir);
  if (existing) {
    ensureVerusRustToolchain(options.offline === true);
    return existing;
  }

  if (options.offline === true) {
    throw new Error(
      `Pinned Verus binary not found in ${cacheDir} (and --offline prevented download). Set VERUS_BIN or run without --offline.`,
    );
  }
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error(
      `Automated pinned Verus provisioning currently supports linux/x64 only (got ${process.platform}/${process.arch}). Set VERUS_BIN to a local Verus ${VERUS_PINNED_VERSION} binary.`,
    );
  }

  await mkdir(cacheDir, { recursive: true });
  const zipPath = join(cacheDir, VERUS_PINNED_LINUX_X64_ASSET);
  if (!existsSync(zipPath)) {
    const dl = spawnSync("curl", ["-fsSL", "-o", zipPath, VERUS_PINNED_LINUX_X64_URL], {
      encoding: "utf8",
      timeout: 180_000,
    });
    if (dl.error || dl.status !== 0) {
      throw new Error(
        `Failed to download pinned Verus release ${VERUS_PINNED_VERSION}: ${dl.stderr || dl.error?.message}`,
      );
    }
  }

  const zipBytes = await readFile(zipPath);
  const actualSha = sha256Hex(zipBytes);
  if (!constantTimeHexEqual(actualSha, VERUS_PINNED_LINUX_X64_SHA256)) {
    throw new Error(
      `Pinned Verus archive SHA-256 mismatch! Expected ${VERUS_PINNED_LINUX_X64_SHA256}, got ${actualSha}.`,
    );
  }

  const extractDir = join(cacheDir, VERUS_PINNED_VERSION);
  await mkdir(extractDir, { recursive: true });
  const unzip = spawnSync("unzip", ["-qo", zipPath, "-d", extractDir], {
    encoding: "utf8",
    timeout: 60_000,
  });
  if (unzip.error || unzip.status !== 0) {
    throw new Error(`Failed to extract Verus archive: ${unzip.stderr || unzip.error?.message}`);
  }

  const verusBin = join(extractDir, "verus-x86-linux", "verus");
  if (!existsSync(verusBin)) {
    throw new Error(`Extracted Verus archive missing binary at ${verusBin}`);
  }
  await chmod(verusBin, 0o755);

  // Ensure Verus's pinned rustup toolchain is installed when rustup is available.
  ensureVerusRustToolchain(false);

  return verusBin;
}

function parseVerusVersion(verusBin) {
  const res = spawnSync(verusBin, ["--version"], { encoding: "utf8", timeout: 30_000 });
  if (res.error || res.status !== 0) {
    throw new Error(`verus --version failed: ${res.stderr || res.error?.message}`);
  }
  const m = /Version:\s*([^\s]+)/i.exec(res.stdout);
  return m?.[1] ?? VERUS_PINNED_VERSION;
}

/**
 * Executes real pinned `verus` CLI against all 3 `wasm-plugins-v2/<id>/src/policy_core.rs` crates
 * and returns exact verified counts and SHA-256 commitments.
 */
export async function verifyVerusPlugins(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const verusBin = await ensurePinnedVerusBin({
    offline: options.offline === true,
    ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
  });
  const verusVersion = parseVerusVersion(verusBin);

  const plugins = [];
  let totalVerifiedItems = 0;
  let totalErrors = 0;

  for (const target of VERUS_PLUGIN_TARGETS) {
    const coreAbs = join(repoRoot, target.policyCoreRelPath);
    const wasmAbs = join(repoRoot, target.wasmRelPath);
    const manifestAbs = join(repoRoot, target.manifestRelPath);

    if (!existsSync(coreAbs)) throw new Error(`Missing policy core: ${target.policyCoreRelPath}`);
    if (!existsSync(wasmAbs)) throw new Error(`Missing plugin wasm: ${target.wasmRelPath}`);
    if (!existsSync(manifestAbs)) throw new Error(`Missing manifest: ${target.manifestRelPath}`);

    const run = spawnSync(verusBin, ["--crate-type=lib", coreAbs], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 180_000,
    });
    if (run.error) throw run.error;
    const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
    const match = /verification results::\s*(\d+)\s+verified,\s*(\d+)\s+errors/i.exec(output);
    const verifiedCount = match ? Number.parseInt(match[1], 10) : 0;
    const errorCount = match ? Number.parseInt(match[2], 10) : 1;

    if (run.status !== 0 || errorCount !== 0 || verifiedCount === 0) {
      throw new Error(
        `Verus verification failed on ${target.policyCoreRelPath} (exit=${run.status}):\n${output}`,
      );
    }

    const [coreBytes, wasmBytes, manifestBytes] = await Promise.all([
      readFile(coreAbs),
      readFile(wasmAbs),
      readFile(manifestAbs),
    ]);
    const manifestObj = JSON.parse(manifestBytes.toString("utf8"));
    const wasmSha256 = sha256Hex(wasmBytes);
    const manifestSha256 = sha256Hex(manifestBytes);
    const proofArtifactSha256 = sha256Hex(coreBytes);

    if (manifestObj.sha256 !== wasmSha256) {
      throw new Error(
        `${target.pluginId}: manifest.json sha256 (${manifestObj.sha256}) disagrees with plugin.wasm (${wasmSha256}). Run build-wasm-plugins-v2.mjs --build.`,
      );
    }

    const proofOutputDigestSha256 = sha256Hex(
      JSON.stringify({
        pluginId: target.pluginId,
        verusVersion,
        policyCoreRelPath: target.policyCoreRelPath,
        proofArtifactSha256,
        verifiedCount,
        errorCount: 0,
      }),
    );

    totalVerifiedItems += verifiedCount;
    plugins.push({
      pluginId: target.pluginId,
      version: String(manifestObj.version ?? "2.0.0"),
      wasiTarget: String(manifestObj.wasiTarget ?? "wasi-0.2"),
      scope: "pure_rust_functional_core_only",
      unverifiedBoundary: "WASI host/guest async I/O glue (main.rs) is tested via live wasmtime smoke, not Verus",
      policyCoreRelPath: target.policyCoreRelPath,
      wasmRelPath: target.wasmRelPath,
      manifestRelPath: target.manifestRelPath,
      wasmSha256,
      manifestSha256,
      formalProof: {
        proofTool: "verus",
        toolVersion: verusVersion,
        pinnedArchiveSha256: VERUS_PINNED_LINUX_X64_SHA256,
        proofArtifactSha256,
        proofOutputDigestSha256,
        verifiedFunctionsCount: verifiedCount,
        errorCount: 0,
        verifiedProperties: target.verifiedProperties,
      },
    });
  }

  return {
    ok: totalErrors === 0 && plugins.length === VERUS_PLUGIN_TARGETS.length,
    tool: "verus",
    verusVersion,
    pinnedReleaseTag: VERUS_PINNED_TAG,
    pinnedLinuxX64Sha256: VERUS_PINNED_LINUX_X64_SHA256,
    scope: "pure_rust_functional_core_only",
    pluginsVerified: plugins.length,
    totalVerifiedItems,
    totalErrors,
    plugins,
  };
}

const SAFE_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;
const EXPECTED_QUINT_SPEC_IDS = [
  "tool_sequence_guard",
  "data_routing_policy",
  "update_floor_store",
  "a2a_trust_transitions",
];

async function resolveContainedRepoFile(rootReal, relPath) {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.trim() !== relPath) {
    return { ok: false, reason: "empty or whitespace-padded path" };
  }
  if (relPath.includes("\0") || relPath.includes("\\")) {
    return { ok: false, reason: "forbidden NUL or backslash in path" };
  }
  if (isAbsolute(relPath) || relPath.startsWith("/") || WINDOWS_DRIVE_PREFIX_RE.test(relPath)) {
    return { ok: false, reason: "absolute path disallowed" };
  }
  const segments = relPath.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return { ok: false, reason: "path traversal or empty segment disallowed" };
  }
  const candidate = resolve(rootReal, relPath);
  const lexicalRel = relative(rootReal, candidate);
  if (
    lexicalRel.length === 0 ||
    lexicalRel === ".." ||
    lexicalRel.startsWith("../") ||
    lexicalRel.startsWith("..\\") ||
    isAbsolute(lexicalRel)
  ) {
    return { ok: false, reason: "resolved path escapes repo root" };
  }

  let st;
  try {
    st = await lstat(candidate);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { ok: false, reason: "missing" };
    }
    return { ok: false, reason: `stat error: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: "symlink disallowed" };
  }
  if (!st.isFile()) {
    return { ok: false, reason: "not a regular file" };
  }

  let canonical;
  try {
    canonical = await realpath(candidate);
  } catch (err) {
    return { ok: false, reason: `realpath error: ${err instanceof Error ? err.message : String(err)}` };
  }
  const canonicalRel = relative(rootReal, canonical);
  if (
    canonicalRel.length === 0 ||
    canonicalRel === ".." ||
    canonicalRel.startsWith("../") ||
    canonicalRel.startsWith("..\\") ||
    isAbsolute(canonicalRel)
  ) {
    return { ok: false, reason: "canonical path escapes repo root via symlinked parent" };
  }
  return { ok: true, absPath: canonical };
}

/**
 * Verifies the committed `formal/attestations/wasm-plugins-v2-formal-attestations.json` against
 * live on-disk `policy_core.rs`, `plugin.wasm`, `manifest.json`, and `formal/quint/*.qnt` hashes.
 * Fails closed on path traversal, symlinks, missing/duplicate plugin or spec targets,
 * non-zero violations/errors, or any SHA-256 mismatch.
 */
export async function verifyCommittedFormalAttestation(options = {}) {
  const rawRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const attRelPath = options.attestationRelPath ?? DEFAULT_ATTESTATION_REL_PATH;
  let rootReal;
  try {
    rootReal = await realpath(rawRoot);
  } catch {
    return { ok: false, failures: [`Missing repo root: ${rawRoot}`] };
  }

  const attFile = await resolveContainedRepoFile(rootReal, attRelPath);
  if (!attFile.ok) {
    return {
      ok: false,
      failures: [
        attFile.reason === "missing"
          ? `Missing formal attestation file: ${attRelPath}`
          : `Unsafe formal attestation file (${attRelPath}): ${attFile.reason}`,
      ],
    };
  }

  let att;
  try {
    att = JSON.parse(await readFile(attFile.absPath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      failures: [`Malformed formal attestation JSON: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  const failures = [];
  if (att?.quint?.totalViolations !== 0) {
    failures.push(`quint: non-zero totalViolations (${String(att?.quint?.totalViolations)})`);
  }
  if (att?.verus?.totalErrors !== 0) {
    failures.push(`verus: non-zero totalErrors (${String(att?.verus?.totalErrors)})`);
  }

  const seenPluginIds = new Set();
  for (const plugin of Array.isArray(att?.plugins) ? att.plugins : []) {
    const pid = typeof plugin?.pluginId === "string" ? plugin.pluginId : "";
    if (!SAFE_PLUGIN_ID_RE.test(pid)) {
      failures.push(`invalid pluginId slug (${String(plugin?.pluginId)})`);
    } else if (seenPluginIds.has(pid)) {
      failures.push(`duplicate pluginId (${pid})`);
    } else {
      seenPluginIds.add(pid);
    }

    if (plugin?.formalProof?.errorCount !== 0) {
      failures.push(`${pid || "unknown"}: non-zero Verus errorCount (${String(plugin?.formalProof?.errorCount)})`);
    }

    for (const [label, rel, expected] of [
      ["policyCore", plugin?.policyCoreRelPath, plugin?.formalProof?.proofArtifactSha256],
      ["wasm", plugin?.wasmRelPath, plugin?.wasmSha256],
      ["manifest", plugin?.manifestRelPath, plugin?.manifestSha256],
    ]) {
      const checked = await resolveContainedRepoFile(rootReal, rel);
      if (!checked.ok) {
        failures.push(
          checked.reason === "missing"
            ? `${pid || "unknown"}: missing ${label} file (${String(rel)})`
            : `${pid || "unknown"}: unsafe ${label} path (${String(rel)}): ${checked.reason}`,
        );
        continue;
      }
      const actual = sha256Hex(await readFile(checked.absPath));
      if (!constantTimeHexEqual(actual, expected)) {
        failures.push(
          `${pid || "unknown"}: ${label} SHA-256 mismatch (disk=${actual.slice(0, 12)} vs att=${String(expected).slice(0, 12)})`,
        );
      }
    }

    const expectedCommitment = sha256Hex(
      JSON.stringify({
        pluginId: plugin?.pluginId,
        version: plugin?.version,
        wasmSha256: plugin?.wasmSha256,
        manifestSha256: plugin?.manifestSha256,
        verusProofArtifactSha256: plugin?.formalProof?.proofArtifactSha256,
        quintSpecSha256: plugin?.quintProof?.quintSpecSha256,
        quintTraceDigestSha256: plugin?.quintProof?.quintTraceDigestSha256,
      }),
    );
    if (!constantTimeHexEqual(expectedCommitment, plugin?.proofCommitmentSha256)) {
      failures.push(`${pid || "unknown"}: proofCommitmentSha256 mismatch`);
    }
  }

  for (const target of VERUS_PLUGIN_TARGETS) {
    if (!seenPluginIds.has(target.pluginId)) {
      failures.push(`missing required wasm-plugins-v2 target (${target.pluginId})`);
    }
  }

  const seenSpecIds = new Set();
  for (const spec of Array.isArray(att?.quint?.specs) ? att.quint.specs : []) {
    const sid = typeof spec?.id === "string" ? spec.id : "";
    if (!sid) {
      failures.push("quint: missing spec id");
      continue;
    }
    if (seenSpecIds.has(sid)) {
      failures.push(`quint/${sid}: duplicate spec entry`);
      continue;
    }
    seenSpecIds.add(sid);
    if (spec?.violations !== 0) {
      failures.push(`quint/${sid}: non-zero violations (${String(spec?.violations)})`);
    }
    const checked = await resolveContainedRepoFile(rootReal, spec?.file);
    if (!checked.ok) {
      failures.push(
        checked.reason === "missing"
          ? `quint/${sid}: missing spec file (${String(spec?.file)})`
          : `quint/${sid}: unsafe spec path (${String(spec?.file)}): ${checked.reason}`,
      );
      continue;
    }
    const actual = sha256Hex(await readFile(checked.absPath));
    if (!constantTimeHexEqual(actual, spec?.specSha256)) {
      failures.push(`quint/${sid}: spec SHA-256 mismatch`);
    }
  }

  for (const expectedSpecId of EXPECTED_QUINT_SPEC_IDS) {
    if (!seenSpecIds.has(expectedSpecId)) {
      failures.push(`quint: missing required spec (${expectedSpecId})`);
    }
  }

  return {
    ok:
      failures.length === 0 &&
      Array.isArray(att?.plugins) &&
      att.plugins.length === VERUS_PLUGIN_TARGETS.length &&
      seenPluginIds.size === VERUS_PLUGIN_TARGETS.length &&
      seenSpecIds.size === EXPECTED_QUINT_SPEC_IDS.length,
    failures,
    attestation: att,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const argv = process.argv.slice(2);
  const asJson = argv.includes("--json");
  const offline = argv.includes("--offline");
  const verifyOnly = argv.includes("--verify-attestation");
  const writeIdx = argv.indexOf("--write-attestation");
  const writeRel =
    writeIdx !== -1 ? (argv[writeIdx + 1] ?? DEFAULT_ATTESTATION_REL_PATH) : undefined;

  if (verifyOnly) {
    const check = await verifyCommittedFormalAttestation();
    if (asJson) {
      console.log(JSON.stringify(check, null, 2));
    } else {
      console.log(
        `Committed Formal Attestation Check: ${check.ok ? "PASS" : "FAIL"}${check.failures?.length ? ` (${check.failures.join("; ")})` : ""}`,
      );
    }
    if (!check.ok) process.exitCode = 1;
  } else {
    const report = await verifyVerusPlugins({ offline });

    if (writeRel) {
      // Combine with live Quint verification so the committed attestation binds BOTH Verus + Quint!
      const { verifyFormalQuint } = await import("./verify-formal-quint.mjs");
      const quintReport = await verifyFormalQuint({ maxSamplesPerSpec: 2_500 });
      const attestation = {
        schemaVersion: 1,
        generatedBy: "scripts/verify-verus-plugins.mjs + scripts/verify-formal-quint.mjs",
        scope: "pure_rust_functional_core_only",
        z3PolicySeamScript: "scripts/verify-formal-policy-z3.py",
        verus: {
          version: report.verusVersion,
          pinnedReleaseTag: report.pinnedReleaseTag,
          pinnedLinuxX64Sha256: report.pinnedLinuxX64Sha256,
          pluginsVerified: report.pluginsVerified,
          totalVerifiedItems: report.totalVerifiedItems,
          totalErrors: report.totalErrors,
        },
        quint: {
          quintVersion: quintReport.quintVersion,
          backend: quintReport.backend,
          jvmRequired: quintReport.jvmRequired,
          specsVerified: quintReport.specsVerified,
          totalSimulationTraces: quintReport.totalSimulationTraces,
          totalUnitTestsPassed: quintReport.totalUnitTestsPassed,
          totalViolations: quintReport.totalViolations,
          combinedSpecSha256: quintReport.combinedSpecSha256,
          combinedTraceDigestSha256: quintReport.combinedTraceDigestSha256,
          specs: quintReport.specs,
        },
        plugins: report.plugins.map((p) => {
          const commitmentSha256 = sha256Hex(
            JSON.stringify({
              pluginId: p.pluginId,
              version: p.version,
              wasmSha256: p.wasmSha256,
              manifestSha256: p.manifestSha256,
              verusProofArtifactSha256: p.formalProof.proofArtifactSha256,
              quintSpecSha256: quintReport.combinedSpecSha256,
              quintTraceDigestSha256: quintReport.combinedTraceDigestSha256,
            }),
          );
          return {
            ...p,
            quintProof: {
              quintVersion: quintReport.quintVersion,
              quintSpecSha256: quintReport.combinedSpecSha256,
              quintTraceDigestSha256: quintReport.combinedTraceDigestSha256,
              checkedInvariants: quintReport.specs.flatMap((s) => s.checkedInvariants),
            },
            proofCommitmentSha256: commitmentSha256,
          };
        }),
      };
      const absOut = resolve(REPO_ROOT, writeRel);
      await mkdir(dirname(absOut), { recursive: true });
      await writeFile(absOut, `${JSON.stringify(attestation, null, 2)}\n`, "utf8");
    }

    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `Verus Formal Verification: PASS — ${report.pluginsVerified}/3 wasm-plugins-v2 pure-Rust cores, ${report.totalVerifiedItems} verified items, 0 errors (verus ${report.verusVersion})`,
      );
      for (const p of report.plugins) {
        console.log(
          `  - ${p.pluginId}: ${p.formalProof.verifiedFunctionsCount} verified, 0 errors (core=${p.formalProof.proofArtifactSha256.slice(0, 12)}…, wasm=${p.wasmSha256.slice(0, 12)}…)`,
        );
      }
    }
  }
}
