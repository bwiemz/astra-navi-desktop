#!/usr/bin/env node
/**
 * Deterministic builder for the Astra Navi WebAssembly (WASI / Component Model) plugin example.
 *
 * Compiles `examples/wasm-plugin/src/main.rs` to `examples/wasm-plugin/plugin.wasm` using
 * `rustc --target wasm32-wasip2` (producing a genuine WebAssembly Component Model binary
 * runnable on Wasmtime 46+ with WASI 0.3 enabled by default), verifies the component header,
 * and updates `examples/wasm-plugin/manifest.template.json` with the exact SHA-256 digest.
 *
 * Usage:
 *   node scripts/build-wasm-plugin-example.ts --write
 *   node scripts/build-wasm-plugin-example.ts --check
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { inspectWasmBinary } from "../src/core/wasmPluginHost.ts";

const ROOT = resolve(import.meta.dirname, "..");
const EXAMPLE_DIR = join(ROOT, "examples", "wasm-plugin");
const SOURCE_PATH = join(EXAMPLE_DIR, "src", "main.rs");
const WASM_PATH = join(EXAMPLE_DIR, "plugin.wasm");
const MANIFEST_PATH = join(EXAMPLE_DIR, "manifest.template.json");
const CHECK_ONLY = process.argv.includes("--check") && !process.argv.includes("--write");

export async function buildWasmPluginExample(options: { checkOnly?: boolean } = {}): Promise<{
  sha256: string;
  byteLength: number;
  format: string;
}> {
  const checkOnly = options.checkOnly ?? false;
  if (!checkOnly) {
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
        `${ROOT}=.`,
        SOURCE_PATH,
        "-o",
        WASM_PATH,
      ],
      { stdio: "inherit" },
    );
  }

  if (!existsSync(WASM_PATH)) {
    throw new Error(`Missing compiled WebAssembly component: ${WASM_PATH}`);
  }
  const wasmBytes = await readFile(WASM_PATH);
  const inspected = inspectWasmBinary(wasmBytes);
  if (!inspected.ok) {
    throw new Error(`Invalid WASM binary ${WASM_PATH}: ${inspected.reason}`);
  }
  if (inspected.format !== "component") {
    throw new Error(
      `Expected WebAssembly Component Model binary for ${WASM_PATH}, got ${inspected.format}.`,
    );
  }
  const sha256 = createHash("sha256").update(wasmBytes).digest("hex");

  const manifest = JSON.parse(await readFile(MANIFEST_PATH, "utf8")) as Record<string, unknown>;
  if (checkOnly) {
    if (manifest["runtime"] !== "wasm") {
      throw new Error(`${MANIFEST_PATH}: expected runtime "wasm"`);
    }
    if (manifest["entry"] !== "plugin.wasm") {
      throw new Error(`${MANIFEST_PATH}: expected entry "plugin.wasm"`);
    }
    if (manifest["sha256"] !== sha256) {
      throw new Error(`${MANIFEST_PATH}: sha256 mismatch with ${WASM_PATH}`);
    }
  } else {
    manifest["runtime"] = "wasm";
    manifest["entry"] = "plugin.wasm";
    manifest["defaultEnabled"] = false;
    manifest["sha256"] = sha256;
    await writeFile(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    console.log(
      `Built examples/wasm-plugin/plugin.wasm (${wasmBytes.byteLength} bytes, ${inspected.format}, sha256=${sha256.slice(0, 12)}…)`,
    );
  }

  return { sha256, byteLength: wasmBytes.byteLength, format: inspected.format };
}

const isCli =
  typeof process.argv[1] === "string" && resolve(process.argv[1]) === resolve(import.meta.filename);
if (isCli) {
  await buildWasmPluginExample({ checkOnly: CHECK_ONLY });
}
