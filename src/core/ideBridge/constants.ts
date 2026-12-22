export const IDE_BRIDGE_PROTOCOL_VERSION = 1;
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;
const MAX_WS_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_TEST_OUTPUT_CHARS = 32 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;
/**
 * Aligned strictly inside the 30s `PluginSandbox` ceiling so the bridge and VS Code runner
 * always terminate process groups and return structured JSON before the sandbox kills the plugin.
 */
export const DEFAULT_TEST_TIMEOUT_MS = 20_000;
export const MIN_TEST_TIMEOUT_MS = 1_000;
export const MAX_TEST_TIMEOUT_MS = 25_000;
export const DEFAULT_MAX_BRIDGE_SESSIONS = 8;
export const MAX_DIAGNOSTIC_FILES_PER_SESSION = 500;
export const MAX_DIAGNOSTICS_PER_FILE = 200;
export const MAX_TOTAL_DIAGNOSTICS_PER_SESSION = 5_000;
const MAX_DIAGNOSTIC_FILE_PATH_CHARS = 1_024;
const MAX_DIAGNOSTIC_URI_CHARS = 1_024;
const MAX_DIAGNOSTIC_MESSAGE_CHARS = 1_000;
const MAX_DIAGNOSTIC_SOURCE_CHARS = 80;
const MAX_DIAGNOSTIC_CODE_CHARS = 64;
const MAX_SESSION_WORKSPACES = 64;
const MAX_SESSION_CAPABILITIES = 32;
const CANCEL_RPC_SETTLE_MS = 1_500;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export class IdeTestRunConflictError extends Error {
  readonly statusCode = 409;
  constructor(message = "A test run is already in progress.", options?: ErrorOptions) {
    super(message, options);
    this.name = "IdeTestRunConflictError";
  }
}

export {
  MAX_HTTP_BODY_BYTES,
  MAX_WS_FRAME_BYTES,
  MAX_TEST_OUTPUT_CHARS,
  DEFAULT_RPC_TIMEOUT_MS,
  MAX_DIAGNOSTIC_FILE_PATH_CHARS,
  MAX_DIAGNOSTIC_URI_CHARS,
  MAX_DIAGNOSTIC_MESSAGE_CHARS,
  MAX_DIAGNOSTIC_SOURCE_CHARS,
  MAX_DIAGNOSTIC_CODE_CHARS,
  MAX_SESSION_WORKSPACES,
  MAX_SESSION_CAPABILITIES,
  CANCEL_RPC_SETTLE_MS,
  WS_GUID,
};

export const HOST_TEST_EXECUTION_NOTICE =
  "Executes repository test code directly on the host outside the plugin sandbox (with a minimal sanitized environment).";
