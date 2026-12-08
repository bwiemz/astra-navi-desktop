import {
  DEFAULT_WASM_WASI_TARGET,
  type WasmWasiTarget,
} from "../shared/wasmPluginSandbox.ts";

export const MAX_WASM_PLUGIN_BYTES = 8 * 1024 * 1024;

/**
 * Embedded Ed25519 release verification public key for bundled Astra Navi plugins (`F16b`).
 * The corresponding private signing key is never stored in the repository.
 */
export const BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAT1LLa1xav/AtloWxreovzAjzikQdbL2s2aw7ZLTWTz0=
-----END PUBLIC KEY-----
`;

export const FIRST_PARTY_RELEASE_KEY_ID = "astra-first-party-release" as const;

export const DEFAULT_TRUSTED_PLUGIN_KEYS_PEM: readonly string[] = [
  BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM,
];

export type WasmBinaryFormat = "component" | "core-module";

export interface WasmBinaryInspection {
  ok: true;
  format: WasmBinaryFormat;
  byteLength: number;
}

export interface WasmBinaryInspectionFailure {
  ok: false;
  reason: string;
}

/**
 * Verifies the 8-byte WebAssembly binary header (`\0asm` + version/layer).
 * - Core module: `00 61 73 6d 01 00 00 00`
 * - Component Model (WASI 0.2 / 0.3): `00 61 73 6d <version u16le> 01 00` (e.g. `0d 00 01 00`)
 */
export function inspectWasmBinary(
  bytes: Uint8Array,
): WasmBinaryInspection | WasmBinaryInspectionFailure {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 8) {
    return {
      ok: false,
      reason: "WebAssembly plugin binary is empty or shorter than the 8-byte WASM header.",
    };
  }
  if (bytes.byteLength > MAX_WASM_PLUGIN_BYTES) {
    return {
      ok: false,
      reason: `WebAssembly plugin binary exceeds maximum size (${bytes.byteLength} > ${MAX_WASM_PLUGIN_BYTES} bytes).`,
    };
  }
  if (bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    return {
      ok: false,
      reason: "WebAssembly plugin entry does not start with valid \\0asm magic bytes.",
    };
  }
  const versionLo = bytes[4] ?? 0;
  const versionHi = bytes[5] ?? 0;
  const layerLo = bytes[6] ?? 0;
  const layerHi = bytes[7] ?? 0;
  if (layerLo === 0x01 && layerHi === 0x00) {
    return { ok: true, format: "component", byteLength: bytes.byteLength };
  }
  if (versionLo === 0x01 && versionHi === 0x00 && layerLo === 0x00 && layerHi === 0x00) {
    return { ok: true, format: "core-module", byteLength: bytes.byteLength };
  }
  return {
    ok: false,
    reason: `Unsupported WebAssembly binary header version/layer (${versionLo}.${versionHi}/${layerLo}.${layerHi}).`,
  };
}

/** Resolves a WASM manifest's WASI target (`"wasi-0.2"` or `"wasi-0.3"`). */
export function getPluginWasiTarget(manifest: { wasiTarget?: WasmWasiTarget }): WasmWasiTarget {
  return manifest.wasiTarget ?? DEFAULT_WASM_WASI_TARGET;
}
