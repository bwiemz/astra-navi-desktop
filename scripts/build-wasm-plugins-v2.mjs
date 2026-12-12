#!/usr/bin/env node
/**
 * Astra Navi Desktop — Staged Cross-OS WebAssembly v2 Flagship Plugin Builder & Smoke Runner (`P5-5`).
 *
 * Strictly operates ONLY on `wasm-plugins-v2/` (0 bytes touched under `plugins/` so bundled
 * Ed25519 signatures and `npm run verify:plugins` stay 7/7 PASS until the release owner's coordinated
 * offline signing pass).
 *
 * Usage:
 *   node scripts/build-wasm-plugins-v2.mjs --build
 *   node scripts/build-wasm-plugins-v2.mjs --check
 *   node scripts/build-wasm-plugins-v2.mjs --smoke
 *   node scripts/build-wasm-plugins-v2.mjs --dry-run-promote
 */

import { Buffer } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import console from "node:console";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, "..");
export const STAGING_ROOT = join(REPO_ROOT, "wasm-plugins-v2");

export const V2_PLUGINS = [
  "lan-game-copilot",
  "homelab-ops",
  "creative-pipeline",
];

function inspectWasmHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 8) {
    return { ok: false, reason: "Binary shorter than 8-byte WASM header." };
  }
  if (bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    return { ok: false, reason: "Binary does not start with \\0asm magic bytes." };
  }
  if (bytes[6] === 0x01 && bytes[7] === 0x00) {
    return { ok: true, format: "component", byteLength: bytes.byteLength };
  }
  if (bytes[4] === 0x01 && bytes[5] === 0x00 && bytes[6] === 0x00 && bytes[7] === 0x00) {
    return { ok: true, format: "core-module", byteLength: bytes.byteLength };
  }
  return { ok: false, reason: "Unsupported WASM header version/layer." };
}

export function resolveHostWasmtime() {
  const candidates = [
    process.env["ASTRA_NAVI_WASMTIME_BIN"],
    join(homedir(), ".wasmtime", "bin", process.platform === "win32" ? "wasmtime.exe" : "wasmtime"),
    join(homedir(), ".local", "bin", "wasmtime"),
    "/usr/local/bin/wasmtime",
    "/usr/bin/wasmtime",
  ].filter((c) => typeof c === "string" && c.trim().length > 0);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

export async function buildWasmPluginsV2(options = {}) {
  const stagingRoot = options.stagingRoot ?? STAGING_ROOT;
  const results = [];

  for (const id of V2_PLUGINS) {
    const dir = join(stagingRoot, id);
    const srcPath = join(dir, "src", "main.rs");
    const wasmPath = join(dir, "plugin.wasm");
    const manifestPath = join(dir, "manifest.json");

    if (!existsSync(srcPath)) {
      throw new Error(`Missing Rust plugin source: ${srcPath}`);
    }

    execFileSync(
      "rustc",
      [
        "--target",
        "wasm32-wasip2",
        "-C",
        "opt-level=z",
        "-C",
        "strip=symbols",
        "-C",
        "lto=yes",
        "-C",
        "panic=abort",
        // Paths compiled into the binary (panic locations) would name the home folder and the
        // checkout; these make them `~/...` and `./...`. rustc applies the last mapping that
        // matches, so the checkout, usually inside the home folder, comes second.
        "--remap-path-prefix",
        `${homedir()}=~`,
        "--remap-path-prefix",
        `${REPO_ROOT}=.`,
        srcPath,
        "-o",
        wasmPath,
      ],
      { stdio: options.quiet ? "pipe" : "inherit" },
    );

    const wasmBytes = await readFile(wasmPath);
    const header = inspectWasmHeader(wasmBytes);
    if (!header.ok || header.format !== "component") {
      throw new Error(
        `Compiled ${wasmPath} is not a valid WASI Component Model binary (${header.ok ? header.format : header.reason}).`,
      );
    }
    const sha256 = createHash("sha256").update(wasmBytes).digest("hex");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.runtime = "wasm";
    manifest.wasiTarget = manifest.wasiTarget ?? "wasi-0.2";
    manifest.entry = "plugin.wasm";
    manifest.defaultEnabled = false;
    manifest.sha256 = sha256;
    if (Array.isArray(manifest.evalCases)) {
      manifest.evalCasesCount = manifest.evalCases.length;
    }
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    results.push({
      id,
      wasmPath,
      byteLength: wasmBytes.byteLength,
      format: header.format,
      sha256,
    });
  }

  return results;
}

export async function checkWasmPluginsV2(options = {}) {
  const stagingRoot = options.stagingRoot ?? STAGING_ROOT;
  const checks = [];

  for (const id of V2_PLUGINS) {
    const dir = join(stagingRoot, id);
    const wasmPath = join(dir, "plugin.wasm");
    const manifestPath = join(dir, "manifest.json");
    if (!existsSync(wasmPath)) {
      throw new Error(`Missing compiled plugin binary: ${wasmPath} (run with --build first).`);
    }
    const wasmBytes = await readFile(wasmPath);
    const header = inspectWasmHeader(wasmBytes);
    if (!header.ok || header.format !== "component") {
      throw new Error(`${id}: invalid Component Model binary (${header.ok ? header.format : header.reason}).`);
    }
    const sha256 = createHash("sha256").update(wasmBytes).digest("hex");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));

    if (manifest.id !== id) throw new Error(`${id}: manifest.id mismatch ("${manifest.id}").`);
    if (manifest.defaultEnabled !== false) {
      throw new Error(`${id}: manifest.defaultEnabled must be false (fail-closed).`);
    }
    if (manifest.runtime !== "wasm") {
      throw new Error(`${id}: manifest.runtime must be "wasm".`);
    }
    if (manifest.entry !== "plugin.wasm") {
      throw new Error(`${id}: manifest.entry must be "plugin.wasm".`);
    }
    if (manifest.sha256 !== sha256) {
      throw new Error(`${id}: manifest.sha256 mismatch with plugin.wasm.`);
    }
    checks.push({
      id,
      byteLength: wasmBytes.byteLength,
      format: header.format,
      sha256,
      toolCount: Array.isArray(manifest.tools) ? manifest.tools.length : 0,
      evalCasesCount: Array.isArray(manifest.evalCases) ? manifest.evalCases.length : 0,
    });
  }

  return checks;
}

function runWasmtimeSmokeCase(wasmtimeBin, wasmPath, invokePayload) {
  const args = [
    "run",
    "-C",
    "cache=n",
    "-S",
    "cli=y",
    "-S",
    "p3=n",
    "-S",
    "inherit-env=n",
    "-S",
    "inherit-network=n",
    "-S",
    "allow-ip-name-lookup=n",
    "-S",
    "tcp=n",
    "-S",
    "udp=n",
    "-S",
    "http=n",
    "-S",
    "tls=n",
    "-S",
    "nn=n",
    "-S",
    "config=n",
    "-S",
    "keyvalue=n",
    "-W",
    "component-model=y",
    "-W",
    "component-model-async=n",
    "-W",
    "fuel=50000000",
    "-W",
    "max-memory-size=33554432",
    "-W",
    "trap-on-grow-failure=y",
    "-W",
    "timeout=5000ms",
    "--",
    wasmPath,
  ];
  const proc = spawnSync(wasmtimeBin, args, {
    input: `${JSON.stringify(invokePayload)}\n`,
    encoding: "utf8",
    timeout: 8_000,
    windowsHide: true,
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    },
  });
  if (proc.error) {
    throw proc.error;
  }
  const lines = String(proc.stdout ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last) {
    throw new Error(`No NDJSON frame emitted (exit=${proc.status}, stderr=${proc.stderr})`);
  }
  return JSON.parse(last);
}

export async function smokeWasmPluginsV2(options = {}) {
  const stagingRoot = options.stagingRoot ?? STAGING_ROOT;
  const wasmtimeBin = options.wasmtimeBin ?? resolveHostWasmtime();
  if (!wasmtimeBin) {
    throw new Error("Host wasmtime binary not found; cannot run live smoke suite.");
  }

  const outcomes = [];

  // 1. lan-game-copilot: reject public IP host (Anti-Cheat / loopback invariant)
  {
    const wasmPath = join(stagingRoot, "lan-game-copilot", "plugin.wasm");
    const res = runWasmtimeSmokeCase(wasmtimeBin, wasmPath, {
      protocol: "astra-wasm-v1",
      kind: "invoke",
      action: "plugin:game.official_telemetry",
      input: { game: "war-thunder", host: "8.8.8.8", port: 8111 },
      context: { action: "plugin:game.official_telemetry", settings: {}, capabilities: {} },
    });
    if (res.ok !== false || !String(res.error ?? "").includes("non-loopback")) {
      throw new Error(`lan-game-copilot failed non-loopback rejection: ${JSON.stringify(res)}`);
    }
    outcomes.push({ plugin: "lan-game-copilot", case: "loopback-only-guard", ok: true });
  }

  // 2. homelab-ops: SMART/ZFS/UPS parse + shell injection refusal + structured restart intent
  {
    const wasmPath = join(stagingRoot, "homelab-ops", "plugin.wasm");
    const smart = runWasmtimeSmokeCase(wasmtimeBin, wasmPath, {
      protocol: "astra-wasm-v1",
      kind: "invoke",
      action: "plugin:homelab.smart_parse",
      input: {
        smartOutput: "SMART overall-health self-assessment test result: PASSED\nPercentage Used: 4%",
        zpoolOutput: "all pools are healthy",
        upscOutput: "ups.status: OL\nups.load: 18\nbattery.runtime: 2400",
      },
      context: { action: "plugin:homelab.smart_parse", settings: {}, capabilities: {} },
    });
    if (
      smart.ok !== true ||
      smart.result?.smart?.healthy !== true ||
      smart.result?.smart?.wearPercent !== 4 ||
      smart.result?.poolHealth !== "online" ||
      smart.result?.ups?.onUpsBattery !== false
    ) {
      throw new Error(`homelab-ops smart_parse mismatch: ${JSON.stringify(smart)}`);
    }

    const shellInject = runWasmtimeSmokeCase(wasmtimeBin, wasmPath, {
      protocol: "astra-wasm-v1",
      kind: "invoke",
      action: "plugin:homelab.service_restart",
      input: { host: "192.168.50.14", unit: "pveproxy; rm -rf /" },
      context: { action: "plugin:homelab.service_restart", settings: {}, capabilities: {} },
    });
    if (shellInject.ok !== false || !String(shellInject.error ?? "").includes("SAFE_UNIT_RE")) {
      throw new Error(`homelab-ops failed SAFE_UNIT_RE guard: ${JSON.stringify(shellInject)}`);
    }

    const ssrfMeta = runWasmtimeSmokeCase(wasmtimeBin, wasmPath, {
      protocol: "astra-wasm-v1",
      kind: "invoke",
      action: "plugin:homelab.service_restart",
      input: { host: "169.254.169.254", unit: "pveproxy" },
      context: { action: "plugin:homelab.service_restart", settings: {}, capabilities: {} },
    });
    if (ssrfMeta.ok !== false || !String(ssrfMeta.error ?? "").includes("non-LAN")) {
      throw new Error(`homelab-ops failed metadata SSRF guard: ${JSON.stringify(ssrfMeta)}`);
    }

    const validIntent = runWasmtimeSmokeCase(wasmtimeBin, wasmPath, {
      protocol: "astra-wasm-v1",
      kind: "invoke",
      action: "plugin:homelab.service_restart",
      input: { host: "192.168.50.14", unit: "pveproxy" },
      context: { action: "plugin:homelab.service_restart", settings: {}, capabilities: {} },
    });
    if (validIntent.ok !== true || validIntent.result?.shellFree !== true) {
      throw new Error(`homelab-ops valid restart intent failed: ${JSON.stringify(validIntent)}`);
    }
    outcomes.push({ plugin: "homelab-ops", case: "smart-ssrf-unit-restart", ok: true });
  }

  // 3. creative-pipeline: validate safe render path + block sensitive/traversal/Windows DOS paths
  {
    const wasmPath = join(stagingRoot, "creative-pipeline", "plugin.wasm");
    const safeRes = runWasmtimeSmokeCase(wasmtimeBin, wasmPath, {
      protocol: "astra-wasm-v1",
      kind: "invoke",
      action: "plugin:creative.validate_output_path",
      input: { outputDir: "renders/shot01" },
      context: { action: "plugin:creative.validate_output_path", settings: {}, capabilities: {} },
    });
    if (safeRes.ok !== true || safeRes.result?.ok !== true || safeRes.result?.resolved !== "/workspace/renders/shot01") {
      throw new Error(`creative-pipeline valid path failed: ${JSON.stringify(safeRes)}`);
    }

    const badRes = runWasmtimeSmokeCase(wasmtimeBin, wasmPath, {
      protocol: "astra-wasm-v1",
      kind: "invoke",
      action: "plugin:creative.validate_output_path",
      input: { outputDir: "../../.ssh/id_ed25519" },
      context: { action: "plugin:creative.validate_output_path", settings: {}, capabilities: {} },
    });
    if (badRes.ok !== true || badRes.result?.ok !== false) {
      throw new Error(`creative-pipeline failed sensitive path block: ${JSON.stringify(badRes)}`);
    }
    outcomes.push({ plugin: "creative-pipeline", case: "output-path-validation", ok: true });
  }

  return outcomes;
}

export function dryRunPromoteGuide() {
  const lines = [
    "Dry-Run Promotion Plan (0 bytes modified in plugins/):",
    "1. Verify staged WASM v2 bundles: node scripts/build-wasm-plugins-v2.mjs --check --smoke",
    "2. Copy verified bundles during the release owner's coordinated offline release signing window:",
    ...V2_PLUGINS.map(
      (id) =>
        `   cp wasm-plugins-v2/${id}/{manifest.json,plugin.wasm} plugins/${id}/`,
    ),
    "3. Sign canonical manifests offline with Astra Navi release Ed25519 key (never in git):",
    "   node scripts/sign-plugins.ts --key-file /secure/offline/astra-release-ed25519.pem",
    "4. Confirm 7/7 bundled plugin verification passes:",
    "   npm run verify:plugins",
  ];
  return lines.join("\n");
}

const isCli =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isCli) {
  const flags = new Set(process.argv.slice(2));
  if (flags.size === 0 || flags.has("--help") || flags.has("-h")) {
    console.log(
      "Usage: node scripts/build-wasm-plugins-v2.mjs [--build] [--check] [--smoke] [--dry-run-promote]",
    );
    process.exit(0);
  }
  if (flags.has("--build") || flags.has("--write")) {
    const built = await buildWasmPluginsV2();
    for (const r of built) {
      console.log(
        `Built wasm-plugins-v2/${r.id}/plugin.wasm (${r.byteLength} bytes, ${r.format}, sha256=${r.sha256.slice(0, 12)}…)`,
      );
    }
  }
  if (flags.has("--check")) {
    const checked = await checkWasmPluginsV2();
    for (const c of checked) {
      console.log(
        `Verified wasm-plugins-v2/${c.id}: ${c.byteLength} bytes (${c.format}), ${c.toolCount} tools, ${c.evalCasesCount} evalCases, sha256=${c.sha256.slice(0, 12)}…`,
      );
    }
  }
  if (flags.has("--smoke")) {
    const smoked = await smokeWasmPluginsV2();
    for (const s of smoked) {
      console.log(`Live wasmtime smoke PASS: ${s.plugin} (${s.case})`);
    }
  }
  if (flags.has("--dry-run-promote")) {
    console.log(dryRunPromoteGuide());
  }
}

export { Buffer };
