/**
 * Constants and validation patterns shared by `wasmWorkflowRunner` modules.
 */

export const WASM_WORKFLOW_MAX_STEPS = 16 as const;
export const WASM_WORKFLOW_MAX_CONCURRENT_STEPS = 4 as const;
export const WASM_WORKFLOW_DEFAULT_TIMEOUT_MS = 30_000;
export const WASM_WORKFLOW_MAX_TIMEOUT_MS = 300_000;
export const WASM_WORKFLOW_DEFAULT_FUEL_BUDGET = 2_000_000_000;
export const WASM_WORKFLOW_MAX_FUEL_BUDGET = 20_000_000_000;
export const WASM_WORKFLOW_DEFAULT_STEP_FUEL = 250_000_000;
export const WASM_WORKFLOW_MAX_BINDING_JSON_BYTES = 256 * 1024;
export const WASM_WORKFLOW_MAX_JSON_DEPTH = 16;
export const WASM_WORKFLOW_LOG_GENESIS_HASH = "0".repeat(64);
export const WASM_WORKFLOW_KILL_BUDGET_MS = 100;

export const WASM_WORKFLOW_STEP_CAPABILITIES = [
  "read_untrusted",
  "network",
  "write_vfs",
  "sensitive_data",
  "pure_compute",
] as const;

export const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SAFE_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
export const SAFE_ACTION_RE = /^(?:plugin:)?[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
export const RAW_DIR_FLAG_RE = /(?:^|\s)--dir(?:=|\s|$)/i;

export const FORBIDDEN_HANDLE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "hostFd",
  "rawFd",
  "fileHandle",
  "dirHandle",
  "preopens",
  "dirPreopens",
  "dirPreopen",
  "preopenPath",
  "hostPreopen",
  "__hostHandle",
  "writableDirs",
]);

export const FORBIDDEN_BINDING_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
