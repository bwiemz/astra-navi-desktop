#!/usr/bin/env node
/**
 * Astra Navi WebAssembly Plugin Developer SDK Scaffold CLI (`T-3b`).
 *
 * Scaffolds a fail-closed WASI 0.2 or WASI 0.3 WebAssembly plugin directory matching
 * Astra's `PluginManifestSchema` (`runtime: "wasm"`), `wit/astra-plugin.wit`, and
 * `astra-wasm-v1` NDJSON stdio framing.
 *
 * Usage:
 *   node scripts/create-wasm-plugin.mjs --name <slug> [--wasi 0.2|0.3] [--lang wat|rust|ts] [--out <dir>] [--author <name>] [--force]
 */

import { Buffer } from "node:buffer";
import console from "node:console";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const PLUGIN_SLUG_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const SUPPORTED_LANGS = new Set(["wat", "rust", "ts"]);

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const REPO_WIT_PATH = join(REPO_ROOT, "wit", "astra-plugin.wit");

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates a plugin slug strictly against Astra's `PluginManifestSchema` ID rules
 * and blocks path traversal / Windows device name hazards fail-closed.
 */
export function validatePluginSlug(rawSlug) {
  if (typeof rawSlug !== "string") {
    return { ok: false, reason: "Plugin --name slug must be a string." };
  }
  const slug = rawSlug.trim();
  if (!slug || hasControlChars(rawSlug)) {
    return { ok: false, reason: "Plugin --name slug cannot be empty or contain control characters." };
  }
  if (
    slug.includes("..") ||
    slug.includes("/") ||
    slug.includes("\\") ||
    slug.includes(":") ||
    slug.endsWith(".")
  ) {
    return {
      ok: false,
      reason: `Refused unsafe plugin slug "${slug}": path separators, "..", colons, and trailing dots are forbidden.`,
    };
  }
  if (!PLUGIN_SLUG_RE.test(slug)) {
    return {
      ok: false,
      reason: `Invalid plugin slug "${slug}": must match /^[a-z0-9][a-z0-9._-]{1,63}$/.`,
    };
  }
  if (WINDOWS_RESERVED_RE.test(slug)) {
    return {
      ok: false,
      reason: `Refused reserved device name "${slug}" as plugin slug.`,
    };
  }
  return { ok: true, slug };
}

/** Normalizes `--wasi` flag (`"0.2"` | `"wasi-0.2"` | `"0.3"` | `"wasi-0.3"`). */
export function normalizeWasiOption(rawWasi) {
  const val = String(rawWasi ?? "0.3").trim().toLowerCase();
  if (val === "0.2" || val === "wasi-0.2") return { ok: true, wasiTarget: "wasi-0.2", short: "0.2" };
  if (val === "0.3" || val === "wasi-0.3") return { ok: true, wasiTarget: "wasi-0.3", short: "0.3" };
  return {
    ok: false,
    reason: `Invalid --wasi value "${String(rawWasi)}": expected "0.2" or "0.3".`,
  };
}

/** Validates `--lang` flag (`"wat"` | `"rust"` | `"ts"`). */
export function normalizeLangOption(rawLang) {
  const val = String(rawLang ?? "rust").trim().toLowerCase();
  if (!SUPPORTED_LANGS.has(val)) {
    return {
      ok: false,
      reason: `Invalid --lang value "${String(rawLang)}": expected "wat", "rust", or "ts".`,
    };
  }
  return { ok: true, lang: val };
}

function toDisplayName(slug) {
  return slug
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ")
    .slice(0, 80);
}

function toToolPrefix(slug) {
  const cleaned = slug.replace(/[^a-z0-9._-]/g, "_").slice(0, 44);
  return cleaned || "custom";
}

function toRustCrateName(slug) {
  let name = slug.replace(/[^a-z0-9_]/g, "_");
  if (/^[0-9]/.test(name)) name = `p_${name}`;
  return name.slice(0, 64);
}

// =========================================================================
// Minimal Pure-JS WASI Core WASM Binary Assembler (matching plugin.wat)
// =========================================================================

function encodeUnsignedLeb128(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function encodeSignedLeb128(value) {
  const out = [];
  let v = value | 0;
  let more = true;
  while (more) {
    let byte = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      more = false;
    } else {
      byte |= 0x80;
    }
    out.push(byte);
  }
  return out;
}

function encodeWasmString(text) {
  const bytes = Buffer.from(text, "utf8");
  return [...encodeUnsignedLeb128(bytes.byteLength), ...bytes];
}

function encodeWasmSection(sectionId, payload) {
  return [sectionId, ...encodeUnsignedLeb128(payload.length), ...payload];
}

/**
 * Emits a genuine, minimal runnable WASI `plugin.wasm` binary identical in behavior to the
 * generated `plugin.wat`: calls `wasi_snapshot_preview1::fd_write(1, ...)` to print the
 * `astra-wasm-v1` JSON result line to stdout and exits 0 cleanly under `wasmtime`.
 */
export function assembleStarterWasiWasm(stdoutLine) {
  const msgBytes = Buffer.from(stdoutLine, "utf8");

  // Type section: type 0 = (i32,i32,i32,i32)->i32; type 1 = ()->()
  const typeSection = encodeWasmSection(0x01, [
    0x02,
    0x60, 0x04, 0x7f, 0x7f, 0x7f, 0x7f, 0x01, 0x7f,
    0x60, 0x00, 0x00,
  ]);

  // Import section: wasi_snapshot_preview1.fd_write -> func type 0
  const importSection = encodeWasmSection(0x02, [
    0x01,
    ...encodeWasmString("wasi_snapshot_preview1"),
    ...encodeWasmString("fd_write"),
    0x00,
    0x00,
  ]);

  // Function section: 1 local function (_start) of type 1
  const funcSection = encodeWasmSection(0x03, [0x01, 0x01]);

  // Memory section: 1 linear memory (min 1 page = 64 KiB)
  const memorySection = encodeWasmSection(0x05, [0x01, 0x00, 0x01]);

  // Export section: "memory" (mem 0) and "_start" (func 1)
  const exportSection = encodeWasmSection(0x07, [
    0x02,
    ...encodeWasmString("memory"), 0x02, 0x00,
    ...encodeWasmString("_start"), 0x00, 0x01,
  ]);

  // Code section: _start stores iovec at [0..8] pointing to [16..16+len] and calls fd_write(1,0,1,8)
  const bodyInstructions = [
    0x00, // 0 local declarations
    0x41, 0x00, // i32.const 0
    0x41, 0x10, // i32.const 16
    0x36, 0x02, 0x00, // i32.store align=2 offset=0
    0x41, 0x04, // i32.const 4
    0x41, ...encodeSignedLeb128(msgBytes.byteLength), // i32.const len
    0x36, 0x02, 0x00, // i32.store align=2 offset=0
    0x41, 0x01, // fd = 1 (stdout)
    0x41, 0x00, // iovs = 0
    0x41, 0x01, // iovs_len = 1
    0x41, 0x08, // nwritten = 8
    0x10, 0x00, // call 0 (fd_write)
    0x1a, // drop
    0x0b, // end
  ];
  const codeSection = encodeWasmSection(0x0a, [
    0x01,
    ...encodeUnsignedLeb128(bodyInstructions.length),
    ...bodyInstructions,
  ]);

  // Data section: active segment at memory 0, offset 16
  const dataSection = encodeWasmSection(0x0b, [
    0x01,
    0x00,
    0x41, 0x10, 0x0b,
    ...encodeUnsignedLeb128(msgBytes.byteLength),
    ...msgBytes,
  ]);

  return Buffer.from([
    0x00, 0x61, 0x73, 0x6d, // \0asm
    0x01, 0x00, 0x00, 0x00, // version 1 (core module)
    ...typeSection,
    ...importSection,
    ...funcSection,
    ...memorySection,
    ...exportSection,
    ...codeSection,
    ...dataSection,
  ]);
}

function escapeWatString(text) {
  let out = "";
  for (const byte of Buffer.from(text, "utf8")) {
    if (byte === 0x22) out += '\\"';
    else if (byte === 0x5c) out += "\\\\";
    else if (byte === 0x0a) out += "\\n";
    else if (byte === 0x0d) out += "\\r";
    else if (byte === 0x09) out += "\\t";
    else if (byte >= 0x20 && byte <= 0x7e) out += String.fromCharCode(byte);
    else out += `\\${byte.toString(16).padStart(2, "0")}`;
  }
  return out;
}

// =========================================================================
// Template Generators
// =========================================================================

function buildManifest(options) {
  const { slug, displayName, author, description, wasiTarget, sha256 } = options;
  const toolName = `plugin:${toToolPrefix(slug)}.hello`;
  return {
    id: slug,
    name: displayName,
    version: "0.1.0",
    author,
    description,
    defaultEnabled: false,
    bridgeKind: "custom",
    runtime: "wasm",
    wasiTarget,
    wasmMaxMemoryMb: 64,
    entry: "plugin.wasm",
    permissions: ["register_tool"],
    tools: [
      {
        name: toolName,
        description: `Read-only starter tool for ${displayName} (${wasiTarget}, zero ambient authority).`,
        requiredScope: "register_tool",
        readOnly: true,
      },
    ],
    evalCases: [
      {
        name: "allows read-only starter tool",
        tool: toolName,
        args: { message: "hello" },
        expectDecision: "allow",
      },
      {
        name: "blocks starter tool when handsOff is active",
        tool: toolName,
        args: {},
        expectDecision: "blocked",
        handsOff: true,
      },
    ],
    sha256,
  };
}

function buildWatSource(slug, wasiTarget, stdoutLine) {
  const byteLen = Buffer.byteLength(stdoutLine, "utf8");
  const escaped = escapeWatString(stdoutLine);
  const witWorld = wasiTarget === "wasi-0.3" ? "astra-plugin" : "astra-plugin-wasi02";
  return `;; Astra Navi WebAssembly Plugin Starter (${slug})
;; Target: ${wasiTarget} (WIT package astra:plugin@0.3.0, world ${witWorld})
;; Protocol: astra-wasm-v1 NDJSON stdio framing (zero ambient authority)
;;
;; Run directly with Wasmtime:
;;   wasmtime run -C cache=n -S inherit-env=n -S inherit-network=n plugin.wat
(module
  (import "wasi_snapshot_preview1" "fd_write"
    (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)

  ;; Pre-encoded astra-wasm-v1 result line at offset 16 (${byteLen} bytes)
  (data (i32.const 16) "${escaped}")

  (func (export "_start")
    ;; iovec[0].buf = 16
    (i32.store (i32.const 0) (i32.const 16))
    ;; iovec[0].len = ${byteLen}
    (i32.store (i32.const 4) (i32.const ${byteLen}))
    ;; fd_write(stdout=1, iovs=0, iovs_len=1, nwritten=8)
    (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
  )
)
`;
}

function buildRustCargoToml(slug, wasiTarget, description) {
  const crateName = toRustCrateName(slug);
  const world = wasiTarget === "wasi-0.3" ? "astra-plugin" : "astra-plugin-wasi02";
  return `[package]
name = "${crateName}"
version = "0.1.0"
edition = "2021"
description = ${JSON.stringify(description)}

[lib]
crate-type = ["cdylib", "rlib"]

[[bin]]
name = "${crateName}"
path = "src/main.rs"

[profile.release]
opt-level = "z"
lto = true
strip = "symbols"
panic = "abort"

# Optional WIT Component Model binding configuration (wit/astra-plugin.wit):
# [package.metadata.component]
# package = "astra:plugin"
# target = { world = "${world}", path = "wit/astra-plugin.wit" }
`;
}

function buildRustLibRs(slug, wasiTarget) {
  const world = wasiTarget === "wasi-0.3" ? "astra-plugin" : "astra-plugin-wasi02";
  const handlerName = wasiTarget === "wasi-0.3" ? "handler" : "handler-sync";
  const toolName = `plugin:${toToolPrefix(slug)}.hello`;
  return `//! Astra Navi WebAssembly Plugin Starter (${slug})
//!
//! Targets \`wit/astra-plugin.wit\` (\`package astra:plugin@0.3.0\`, world \`${world}\`,
//! interface \`${handlerName}\`) and speaks Astra's \`astra-wasm-v1\` NDJSON stdio framing
//! with zero external crate dependencies.

/// Mirrors \`astra:plugin@0.3.0/types.invoke-request\`.
#[derive(Debug, Clone)]
pub struct InvokeRequest {
    pub action: String,
    pub input_json: String,
    pub settings_json: String,
}

/// Mirrors \`astra:plugin@0.3.0/types.invoke-response\`.
#[derive(Debug, Clone)]
pub struct InvokeResponse {
    pub ok: bool,
    pub result_json: Option<String>,
    pub error: Option<String>,
}

fn json_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('"');
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\\\\""),
            '\\\\' => out.push_str("\\\\\\\\"),
            '\\n' => out.push_str("\\\\n"),
            '\\r' => out.push_str("\\\\r"),
            '\\t' => out.push_str("\\\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Pure, deterministic handler entrypoint aligned with \`astra:plugin@0.3.0/${handlerName}\`.
pub fn handle_invoke(req: &InvokeRequest) -> InvokeResponse {
    if req.action.is_empty() || req.action == "${toolName}" {
        let payload = format!(
            "{{\\"plugin\\":${JSON.stringify(slug).replace(/"/g, '\\"')},\\"wasiTarget\\":${JSON.stringify(wasiTarget).replace(/"/g, '\\"')},\\"action\\":{},\\"message\\":\\"hello from ${slug}\\"}}",
            json_escape(if req.action.is_empty() { "${toolName}" } else { &req.action })
        );
        return InvokeResponse {
            ok: true,
            result_json: Some(payload),
            error: None,
        };
    }
    InvokeResponse {
        ok: false,
        result_json: None,
        error: Some(format!("Unknown action '{}'", req.action)),
    }
}

/// Formats an \`InvokeResponse\` as an \`astra-wasm-v1\` NDJSON frame line.
pub fn format_astra_frame(resp: &InvokeResponse) -> String {
    if resp.ok {
        let result = resp.result_json.as_deref().unwrap_or("null");
        format!(
            "{{\\"protocol\\":\\"astra-wasm-v1\\",\\"kind\\":\\"result\\",\\"ok\\":true,\\"result\\":{}}}",
            result
        )
    } else {
        let err = resp.error.as_deref().unwrap_or("Plugin execution failed.");
        format!(
            "{{\\"protocol\\":\\"astra-wasm-v1\\",\\"kind\\":\\"result\\",\\"ok\\":false,\\"error\\":{}}}",
            json_escape(err)
        )
    }
}
`;
}

function buildRustMainRs(slug) {
  const crateName = toRustCrateName(slug);
  const toolName = `plugin:${toToolPrefix(slug)}.hello`;
  return `use std::io::{self, BufRead, Write};

fn main() {
    let mut line = String::new();
    let _ = io::stdin().lock().read_line(&mut line);
    let trimmed = line.trim();
    let action = if trimmed.contains("${toolName}") {
        "${toolName}".to_string()
    } else {
        "${toolName}".to_string()
    };
    let req = ${crateName}::InvokeRequest {
        action,
        input_json: trimmed.to_string(),
        settings_json: "{}".to_string(),
    };
    let resp = ${crateName}::handle_invoke(&req);
    println!("{}", ${crateName}::format_astra_frame(&resp));
    let _ = io::stdout().flush();
}
`;
}

function buildTsPackageJson(slug, wasiTarget, author, description) {
  const world = wasiTarget === "wasi-0.3" ? "astra-plugin" : "astra-plugin-wasi02";
  return `${JSON.stringify(
    {
      name: slug,
      version: "0.1.0",
      private: true,
      type: "module",
      author,
      description,
      scripts: {
        typecheck: "tsc --noEmit",
        "build:wasm": `jco componentize dist/plugin.js --wit wit/astra-plugin.wit --world-name ${world} -o plugin.wasm`,
        "hash:wasm":
          "node -e 'import(\"node:crypto\").then(async({createHash})=>{const {readFileSync}=await import(\"node:fs\");console.log(createHash(\"sha256\").update(readFileSync(\"plugin.wasm\")).digest(\"hex\"))})'",
      },
      devDependencies: {
        "@bytecodealliance/componentize-js": "^0.18.0",
        "@bytecodealliance/jco": "^1.11.0",
        typescript: "^5.9.0",
      },
    },
    null,
    2,
  )}\n`;
}

function buildTsConfigJson() {
  return `${JSON.stringify(
    {
      compilerOptions: {
        target: "ES2023",
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        outDir: "dist",
        rootDir: "src",
      },
      include: ["src"],
    },
    null,
    2,
  )}\n`;
}

function buildTsSource(slug, wasiTarget) {
  const toolName = `plugin:${toToolPrefix(slug)}.hello`;
  const isAsync = wasiTarget === "wasi-0.3";
  const exportName = isAsync ? "handler" : "handlerSync";
  const worldName = isAsync ? "astra-plugin" : "astra-plugin-wasi02";
  return `/**
 * Astra Navi WebAssembly Plugin Starter (${slug})
 *
 * Targets \`wit/astra-plugin.wit\` (\`package astra:plugin@0.3.0\`, world \`${worldName}\`).
 * Zero ambient authority: never reads host env, raw sockets, or arbitrary host paths.
 */

export interface CapabilitySummary {
  fsRead: boolean;
  fsWrite: boolean;
  vfsRead: boolean;
  network: boolean;
  publicWeb: boolean;
  embed: boolean;
  kv: boolean;
  ws: boolean;
  wasiTarget: string;
  memoryCapBytes: bigint;
  allowedDestinations: string[];
  workspaceGuestPath?: string;
}

export interface InvokeRequest {
  action: string;
  inputJson: string;
  settingsJson: string;
  capabilities: CapabilitySummary;
}

export interface InvokeResponse {
  ok: boolean;
  resultJson?: string;
  error?: string;
}

export const ${exportName} = {
  ${isAsync ? "async " : ""}invoke(req: InvokeRequest): ${isAsync ? "Promise<InvokeResponse>" : "InvokeResponse"} {
    if (req.action === "${toolName}") {
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse(req.inputJson || "{}") as Record<string, unknown>;
      } catch {
        return { ok: false, error: "Invalid JSON input." };
      }
      const message = typeof input["message"] === "string" ? input["message"] : "hello";
      return {
        ok: true,
        resultJson: JSON.stringify({
          plugin: "${slug}",
          wasiTarget: "${wasiTarget}",
          echo: message,
        }),
      };
    }
    return {
      ok: false,
      error: \`Unknown WASM plugin action "\${req.action}".\`,
    };
  },
};
`;
}

function buildReadme(options) {
  const { slug, displayName, lang, wasiTarget } = options;
  const world = wasiTarget === "wasi-0.3" ? "astra-plugin" : "astra-plugin-wasi02";
  const p3Flags =
    wasiTarget === "wasi-0.3"
      ? "-S p3=y -W component-model=y -W component-model-async=y"
      : "-S p3=n -W component-model=y -W component-model-async=n";

  const buildSection =
    lang === "wat"
      ? `## 1. Run & Build (WAT)

This template includes both \`plugin.wat\` and a pre-assembled runnable \`plugin.wasm\` whose SHA-256 is already recorded in \`manifest.json\`.

Test directly with Wasmtime (zero ambient authority flags):

\`\`\`bash
wasmtime run -C cache=n -S cli=y ${p3Flags} -S inherit-env=n -S inherit-network=n plugin.wat
wasmtime run -C cache=n -S cli=y ${p3Flags} -S inherit-env=n -S inherit-network=n plugin.wasm
\`\`\`

After editing \`plugin.wat\`, compile with \`wasm-tools parse plugin.wat -o plugin.wasm\` (or \`wat2wasm\`) and update \`manifest.json\`'s \`"sha256"\` field with \`sha256sum plugin.wasm\`.`
      : lang === "rust"
        ? `## 1. Build (\`wasm32-wasip2\` / Component Model)

Install the Rust WASI 0.2/0.3 target once:

\`\`\`bash
rustup target add wasm32-wasip2
\`\`\`

Compile to a Component Model binary:

\`\`\`bash
cargo build --target wasm32-wasip2 --release
cp target/wasm32-wasip2/release/${toRustCrateName(slug)}.wasm plugin.wasm
\`\`\`

Update \`manifest.json\`'s \`"sha256"\` field with the exact digest of \`plugin.wasm\`:

\`\`\`bash
sha256sum plugin.wasm
\`\`\`

Smoke-test locally under Wasmtime with zero ambient authority:

\`\`\`bash
wasmtime run -C cache=n -S cli=y ${p3Flags} -S inherit-env=n -S inherit-network=n plugin.wasm
\`\`\``
        : `## 1. Build (TypeScript -> Component Model via \`jco\`)

\`\`\`bash
npm install
npm run typecheck
npx tsc
npm run build:wasm
npm run hash:wasm
\`\`\`

Copy the printed 64-character hex digest into \`manifest.json\`'s \`"sha256"\` field, then smoke-test under Wasmtime:

\`\`\`bash
wasmtime run -C cache=n -S cli=y ${p3Flags} -S inherit-env=n -S inherit-network=n plugin.wasm
\`\`\``;

  return `# ${displayName} (\`${slug}\`)

Astra Navi WebAssembly plugin targeting **${wasiTarget}** (\`wit/astra-plugin.wit\`, \`package astra:plugin@0.3.0\`, world \`${world}\`).

- **Fail-closed defaults:** \`"defaultEnabled": false\`, minimal \`"permissions": ["register_tool"]\`, zero network/secret access, \`"wasmMaxMemoryMb": 64\`.
- **Host-mediated capabilities:** Add \`"read_workspace"\` (zero-preopen RO VFS), \`"kv"\` (sealed \`EncryptedStore\` KV), or \`"embed"\` (local-only \`LocalEmbedder\`) only when needed.

${buildSection}

## 2. Local Development Quarantine (\`dev-unsigned\` SHA-256 Pinning)

Unsigned local developer \`.wasm\` plugins can be tested on your local PC without creating an Ed25519 keypair by pinning **both** SHA-256 digests from Astra's PC-local Settings -> Plugins UI (or local CLI):

\`\`\`bash
sha256sum plugin.wasm manifest.json
\`\`\`

Pin the exact \`entrySha256\` and \`manifestSha256\` for plugin ID \`${slug}\`.
- Any 1-byte edit invalidates the pin until re-pinned.
- **Hard-locked capabilities:** \`dev-unsigned\` plugins unconditionally block \`network\`, \`secrets\`, \`host_http\`, and \`host_ws\`.

## 3. Ed25519 Community Publisher Signing

To distribute your WASM plugin to other Astra Navi users (or use allowlisted host-mediated HTTP/WebSocket):

1. Generate an Ed25519 keypair (never commit the private key):
   \`\`\`bash
   openssl genpkey -algorithm ED25519 -out publisher-private.pem
   openssl pkey -in publisher-private.pem -pubout -out publisher-public.pem
   \`\`\`
2. Sign \`manifest.json\` into \`manifest.sig\` using Astra's canonical sorted-JSON Ed25519 signer:
   \`\`\`bash
   node scripts/sign-plugins.ts \\
     --plugins-dir /path/to/plugins-parent \\
     --key-file publisher-private.pem \\
     --public-key-file publisher-public.pem
   \`\`\`
3. Users enroll \`publisher-public.pem\` strictly from their PC-local Settings -> Plugins UI (scoped \`wasm-only\`, with optional plugin-ID allowlist, expiry, and instant revocation).
`;
}

async function loadWitContractText() {
  if (existsSync(REPO_WIT_PATH)) {
    return readFile(REPO_WIT_PATH, "utf8");
  }
  return `package astra:plugin@0.3.0;

interface types {
  record invoke-request {
    action: string,
    input-json: string,
    settings-json: string,
  }
  record invoke-response {
    ok: bool,
    result-json: option<string>,
    error: option<string>,
  }
}

interface handler-sync {
  use types.{invoke-request, invoke-response};
  invoke: func(req: invoke-request) -> invoke-response;
}

interface handler {
  use types.{invoke-request, invoke-response};
  invoke: async func(req: invoke-request) -> invoke-response;
}

world astra-plugin-wasi02 {
  export handler-sync;
}

world astra-plugin {
  export handler;
}
`;
}

/** Programmatic scaffold entrypoint shared by CLI and tests. */
export async function scaffoldWasmPlugin(options) {
  const slugCheck = validatePluginSlug(options.name);
  if (!slugCheck.ok) throw new Error(slugCheck.reason);
  const slug = slugCheck.slug;

  const wasiCheck = normalizeWasiOption(options.wasi ?? "0.3");
  if (!wasiCheck.ok) throw new Error(wasiCheck.reason);
  const { wasiTarget } = wasiCheck;

  const langCheck = normalizeLangOption(options.lang ?? "rust");
  if (!langCheck.ok) throw new Error(langCheck.reason);
  const { lang } = langCheck;

  const rawOut = typeof options.out === "string" ? options.out.trim() : "";
  if (rawOut && hasControlChars(rawOut)) {
    throw new Error("Output directory --out must not contain control characters.");
  }
  const outDir = rawOut ? resolve(rawOut) : resolve(process.cwd(), slug);

  if (existsSync(outDir)) {
    const existing = await readdir(outDir);
    if (existing.length > 0 && !options.force) {
      throw new Error(
        `Refused to overwrite non-empty directory "${outDir}". Pass --force to overwrite.`,
      );
    }
  }

  const displayName = toDisplayName(slug);
  const author =
    typeof options.author === "string" && options.author.trim()
      ? options.author.trim().slice(0, 80)
      : "Community Developer";
  const description =
    typeof options.description === "string" && options.description.trim()
      ? options.description.trim().slice(0, 400)
      : `Astra Navi ${wasiTarget} WebAssembly plugin (${slug}).`;

  const witContent = await loadWitContractText();
  const filesWritten = [];

  await mkdir(join(outDir, "wit"), { recursive: true });
  await writeFile(join(outDir, "wit", "astra-plugin.wit"), witContent, "utf8");
  filesWritten.push("wit/astra-plugin.wit");

  let entrySha256 = "0".repeat(64);

  if (lang === "wat") {
    const stdoutLine = `${JSON.stringify({
      protocol: "astra-wasm-v1",
      kind: "result",
      ok: true,
      result: {
        plugin: slug,
        wasiTarget,
        message: `hello from ${slug}`,
      },
    })}\n`;
    const watSource = buildWatSource(slug, wasiTarget, stdoutLine);
    const wasmBytes = assembleStarterWasiWasm(stdoutLine);
    entrySha256 = createHash("sha256").update(wasmBytes).digest("hex");

    await writeFile(join(outDir, "plugin.wat"), watSource, "utf8");
    await writeFile(join(outDir, "plugin.wasm"), wasmBytes);
    filesWritten.push("plugin.wat", "plugin.wasm");
  } else if (lang === "rust") {
    await mkdir(join(outDir, "src"), { recursive: true });
    await writeFile(join(outDir, "Cargo.toml"), buildRustCargoToml(slug, wasiTarget, description), "utf8");
    await writeFile(join(outDir, "src", "lib.rs"), buildRustLibRs(slug, wasiTarget), "utf8");
    await writeFile(join(outDir, "src", "main.rs"), buildRustMainRs(slug), "utf8");
    filesWritten.push("Cargo.toml", "src/lib.rs", "src/main.rs");
  } else if (lang === "ts") {
    await mkdir(join(outDir, "src"), { recursive: true });
    await writeFile(
      join(outDir, "package.json"),
      buildTsPackageJson(slug, wasiTarget, author, description),
      "utf8",
    );
    await writeFile(join(outDir, "tsconfig.json"), buildTsConfigJson(), "utf8");
    await writeFile(join(outDir, "src", "plugin.ts"), buildTsSource(slug, wasiTarget), "utf8");
    filesWritten.push("package.json", "tsconfig.json", "src/plugin.ts");
  }

  const manifest = buildManifest({
    slug,
    displayName,
    author,
    description,
    wasiTarget,
    sha256: entrySha256,
  });
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(join(outDir, "manifest.json"), manifestText, "utf8");
  filesWritten.push("manifest.json");

  const readmeText = buildReadme({ slug, displayName, lang, wasiTarget });
  await writeFile(join(outDir, "README.md"), readmeText, "utf8");
  filesWritten.push("README.md");

  const manifestSha256 = createHash("sha256").update(manifestText, "utf8").digest("hex");

  return {
    outDir,
    slug,
    lang,
    wasiTarget,
    manifest,
    entrySha256,
    manifestSha256,
    filesWritten: filesWritten.sort(),
  };
}

/** Parses CLI arguments (`--name`, `--wasi`, `--lang`, `--out`, `--author`, `--description`, `--force`, `--help`). */
export function parseCliArgs(argv) {
  const args = {
    help: false,
    force: false,
    name: "",
    wasi: "0.3",
    lang: "rust",
    out: "",
    author: "",
    description: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      args.help = true;
    } else if (token === "--force") {
      args.force = true;
    } else if (token === "--name" || token === "--wasi" || token === "--lang" || token === "--out" || token === "--author" || token === "--description") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Missing value for CLI option ${token}.`);
      }
      args[token.slice(2)] = next;
      i += 1;
    } else if (token && token.startsWith("--") && token.includes("=")) {
      const eq = token.indexOf("=");
      const key = token.slice(2, eq);
      const val = token.slice(eq + 1);
      if (key in args && typeof args[key] === "string") {
        args[key] = val;
      } else {
        throw new Error(`Unknown CLI option "--${key}".`);
      }
    } else {
      throw new Error(`Unexpected CLI argument "${String(token)}".`);
    }
  }
  return args;
}

const USAGE = `Astra Navi WebAssembly Plugin SDK Scaffold CLI

Usage:
  node scripts/create-wasm-plugin.mjs --name <slug> [--wasi 0.2|0.3] [--lang wat|rust|ts] [--out <dir>] [--author <name>] [--force]

Options:
  --name <slug>         Required plugin slug (/^[a-z0-9][a-z0-9._-]{1,63}$/, no path traversal)
  --wasi 0.2|0.3        WASI execution target (default: 0.3)
  --lang wat|rust|ts    Starter language template (default: rust)
  --out <dir>           Output directory (default: ./<slug>)
  --author <name>       Author metadata for manifest.json
  --description <text>  Plugin description for manifest.json
  --force               Allow writing into a non-empty output directory
  -h, --help            Show this usage guide
`;

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }
  if (!parsed.name) {
    console.error("Error: --name <slug> is required.\n");
    console.error(USAGE);
    return 2;
  }
  const result = await scaffoldWasmPlugin(parsed);
  console.log(
    `Scaffolded Astra WASM plugin "${result.slug}" (${result.lang}, ${result.wasiTarget}) at ${result.outDir}`,
  );
  console.log(`Files: ${result.filesWritten.join(", ")}`);
  console.log(`manifest.json SHA-256: ${result.manifestSha256}`);
  if (result.lang === "wat") {
    console.log(`plugin.wasm SHA-256:   ${result.entrySha256}`);
  }
  return 0;
}

const isCli =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isCli) {
  try {
    process.exitCode = await main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
