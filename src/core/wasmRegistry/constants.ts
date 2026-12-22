import { MAX_WASM_PLUGIN_BYTES } from "../pluginWasmMeta.ts";

/**
 * Shared constants and validation patterns for `wasmRegistry` submodules.
 * Sealed `.enc` filename constants remain directly declared in `src/core/wasmRegistry.ts`.
 */

export const WASM_REGISTRY_SCHEMA_VERSION = 1 as const;
export const WASM_REGISTRY_INDEX_FILE = "registry-index.json" as const;
export const WASM_REGISTRY_SIG_FILE = "registry-index.json.sig" as const;

export const WASM_REGISTRY_INDEX_CONTEXT = "astra-navi wasm registry index v1\n" as const;
export const WASM_REGISTRY_ENTRY_CONTEXT = "astra-navi wasm registry entry v1\n" as const;

export const MAX_WASM_REGISTRY_LIFETIME_DAYS = 30 as const;
export const MAX_WASM_REGISTRY_LIFETIME_MS = MAX_WASM_REGISTRY_LIFETIME_DAYS * 24 * 60 * 60 * 1000;
export const DEFAULT_WASM_REGISTRY_CLOCK_SKEW_MS = 5 * 60 * 1000;

export const MAX_WASM_REGISTRY_INDEX_BYTES = 2 * 1024 * 1024;
export const MAX_WASM_REGISTRY_SIG_BYTES = 4 * 1024;
export const MAX_WASM_REGISTRY_COMPONENT_BYTES = MAX_WASM_PLUGIN_BYTES;
export const DEFAULT_AIRGAPPED_HTTPS_TIMEOUT_MS = 10_000;

export const ALLOWED_WASM_REGISTRY_WASI_TARGETS = [
  "wasm32-wasip2",
  "wasm32-wasip3",
] as const;

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
export const SAFE_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
export const SAFE_KEY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const SAFE_TOOL_NAME_RE = /^(?:plugin:)?[a-z0-9][a-z0-9:._-]{1,63}$/;
export const REVOKED_PLUGIN_SPEC_RE = /^[a-z0-9][a-z0-9._-]{1,63}@(?:\*|[0-9A-Za-z._+-]{1,64})$/;
export const RAW_DIR_FLAG_RE = /(?:^|\s)--dir(?:=|\s|$)/i;
export const DARWIN_SYSTEM_ROOT_SYMLINKS: ReadonlySet<string> = new Set(["/var", "/tmp", "/etc"]);
export const FORBIDDEN_PREOPEN_FIELDS = [
  "preopens",
  "dirPreopens",
  "dirMounts",
  "hostMounts",
  "writableDirs",
  "writablePreopens",
  "wasiArgs",
  "wasmtimeArgs",
  "args",
] as const;
